// SPDX-License-Identifier: Apache-2.0
import { Logger } from '@nestjs/common';
import { AuditLog } from '../core/audit/audit-log';
import { PrismaOidcStore } from '../prisma/prisma.service';
import { recordJobSuccess } from '../observability/metrics';

/**
 * What this deployment does on a timer, and when it stops.
 *
 * Three jobs that share nothing except the shape of the problem: each protects a guarantee
 * that decays if nobody re-establishes it. The audit head goes unanchored, a peer's
 * revocations go unnoticed, expired OIDC state accumulates. None of them is part of serving
 * a request, which is why they do not belong in the class that wires up request serving.
 *
 * Collected here mainly so that shutdown is one thing rather than three: every timer is
 * unref'd so it cannot hold the process open, and `stop()` clears all of them. A background
 * job whose only stop path is a scattered clearInterval in a destructor is how a test suite
 * ends up hanging for reasons nobody can find.
 *
 * Each successful run sets its `openresidency_background_job_last_success_timestamp_seconds`
 * gauge. A job that has silently stopped is a timestamp that has stopped advancing, which is
 * the thing to alert on -- a warning line in the log is not.
 */
export interface BackgroundJobDeps {
  audit: AuditLog;
  oidcStore: PrismaOidcStore;
  /** Peers are resolved lazily: federation is configured after this is constructed. */
  federatedPeers: () => unknown[];
  syncFederatedStatusLists: () => Promise<unknown>;
  sweepArrivalNotices: () => Promise<unknown>;
  /** Returns the number of rows removed. A no-op where self-enrolment is not enabled. */
  purgeSelfEnrolment: () => Promise<number>;
  /** Returns how many applications were marked EXPIRED. A no-op where they are not enabled. */
  expireApplications: () => Promise<number>;
  /** Returns how many referrals had lapsed evidence removed (ADR-0016). */
  purgeReferralEvidence: () => Promise<number>;
}

export class BackgroundJobs {
  private readonly log = new Logger('BackgroundJobs');
  private federationTimer?: NodeJS.Timeout;
  private oidcPurgeTimer?: NodeJS.Timeout;
  private arrivalNoticeTimer?: NodeJS.Timeout;
  private auditCheckpointTimer?: NodeJS.Timeout;
  private selfEnrolmentTimer?: NodeJS.Timeout;
  private applicationTimer?: NodeJS.Timeout;
  private referralEvidenceTimer?: NodeJS.Timeout;

  constructor(private deps: BackgroundJobDeps) {}

  /** Start every job. Each decides for itself whether it is enabled. */
  start(): void {
    this.startAuditCheckpoints();
    this.startFederationRefresh();
    this.startOidcPurge();
    this.startArrivalNoticeSweep();
    this.startSelfEnrolmentPurge();
    this.startApplicationExpiry();
    this.startReferralEvidencePurge();
  }

  /** Stop every job. Safe to call when none were started. */
  stop(): void {
    for (const t of [
      this.federationTimer,
      this.oidcPurgeTimer,
      this.auditCheckpointTimer,
      this.arrivalNoticeTimer,
      this.selfEnrolmentTimer,
      this.applicationTimer,
      this.referralEvidenceTimer,
    ]) {
      if (t) clearInterval(t);
    }
  }


  /**
   * Commit to the audit head on an interval, and sign it.
   *
   * The interval IS the exposure: events appended since the last checkpoint are the ones a
   * tail truncation could still take undetected, so a deployment answerable for its log
   * should shorten it rather than accept the default. `AUDIT_CHECKPOINT_SECONDS=0` disables
   * it for deployments that anchor externally on their own schedule.
   *
   * One is written at startup too. A process that ran, recorded events, and was restarted
   * before its first interval elapsed would otherwise leave that whole window unanchored.
   */
  private startAuditCheckpoints(): void {
    const seconds = Number(process.env.AUDIT_CHECKPOINT_SECONDS ?? 300);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      this.log.warn(
        'Audit checkpoints are disabled: the chain can detect edits and reordering, but not ' +
          'having its tail cut. Anchor it externally, or set AUDIT_CHECKPOINT_SECONDS.',
      );
      return;
    }
    const write = () =>
      void this.deps.audit
        .checkpoint()
        .then(() => recordJobSuccess('audit_checkpoint'))
        .catch((e) => this.log.warn(`Audit checkpoint failed: ${(e as Error).message}`));
    write();
    this.auditCheckpointTimer = setInterval(write, seconds * 1000);
    this.auditCheckpointTimer.unref?.();
  }

  /**
   * Re-sync peer status lists on an interval, because a revocation published by a peer is
   * only as timely as our last pull. `FEDERATION_STATUS_REFRESH_SECONDS=0` disables it for
   * deployments that drive the sync themselves.
   */
  private startFederationRefresh(): void {
    if (!this.deps.federatedPeers().length) return;
    const seconds = Number(process.env.FEDERATION_STATUS_REFRESH_SECONDS ?? 900);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.federationTimer = setInterval(() => {
      void this.deps
        .syncFederatedStatusLists()
        .then(() => recordJobSuccess('federation_status_refresh'))
        .catch((e) =>
          this.log.warn(`Federation: status refresh failed: ${(e as Error).message}`),
        );
    }, seconds * 1000);
    // Do not hold the process open for a cache refresh.
    this.federationTimer.unref?.();
  }

  /**
   * Apply arrival notices whose grace period has run, and retry the ones we could not
   * deliver. Only when there are peers: without a trust list nothing can arrive or be sent.
   * `ARRIVAL_NOTICE_SWEEP_SECONDS=0` disables it for deployments that call the sweep route.
   */
  private startArrivalNoticeSweep(): void {
    if (!this.deps.federatedPeers().length) return;
    const seconds = Number(process.env.ARRIVAL_NOTICE_SWEEP_SECONDS ?? 3600);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.arrivalNoticeTimer = setInterval(() => {
      void this.deps
        .sweepArrivalNotices()
        .then(() => recordJobSuccess('arrival_notice_sweep'))
        .catch((e) => this.log.warn(`Arrival notices: sweep failed: ${(e as Error).message}`));
    }, seconds * 1000);
    this.arrivalNoticeTimer.unref?.();
  }

  /**
   * Delete OIDC provider state that has already expired.
   *
   * Nothing reads an expired row -- `PrismaOidcStore` filters on every lookup -- but
   * without a sweep they accumulate for the life of the deployment. This is the busiest
   * table in the system: a row per authorization code, access token, refresh token and
   * session, for every sign-in to every sector service. Left alone it becomes the largest
   * thing in the database and the reason its backups stop fitting.
   *
   * Every replica runs this, which is harmless: the delete is idempotent and the losers of
   * a race simply remove nothing. `OIDC_PURGE_INTERVAL_SECONDS=0` disables it for
   * deployments that would rather sweep from cron.
   */
  private startOidcPurge(): void {
    const seconds = Number(process.env.OIDC_PURGE_INTERVAL_SECONDS ?? 3600);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.oidcPurgeTimer = setInterval(() => {
      void this.deps.oidcStore
        .purgeExpired(new Date())
        .then((n) => {
          recordJobSuccess('oidc_purge');
          if (n > 0) this.log.log(`OIDC: swept ${n} expired provider record(s)`);
        })
        .catch((e) => this.log.warn(`OIDC: expiry sweep failed: ${(e as Error).message}`));
    }, seconds * 1000);
    // A housekeeping sweep must not keep the process alive.
    this.oidcPurgeTimer.unref?.();
  }

  /**
   * Delete self-enrolments nobody completed, and attempts too old to count.
   *
   * An anonymous caller creates this state, so it is the one table whose growth somebody
   * outside the deployment controls. The ceiling on outstanding enrolments counts only
   * unexpired rows, so correctness does not depend on this running; the size of the table
   * does. `SELF_ENROLMENT_PURGE_INTERVAL_SECONDS=0` disables it for deployments that would
   * rather sweep from cron.
   */
  private startSelfEnrolmentPurge(): void {
    const seconds = Number(process.env.SELF_ENROLMENT_PURGE_INTERVAL_SECONDS ?? 600);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.selfEnrolmentTimer = setInterval(() => {
      void this.deps
        .purgeSelfEnrolment()
        .then((n) => {
          recordJobSuccess('self_enrolment_purge');
          if (n > 0) this.log.log(`Self-enrolment: swept ${n} expired record(s)`);
        })
        .catch((e) => this.log.warn(`Self-enrolment: sweep failed: ${(e as Error).message}`));
    }, seconds * 1000);
    this.selfEnrolmentTimer.unref?.();
  }

  /**
   * Mark applications nobody acted on within the jurisdiction's period as EXPIRED.
   *
   * Correctness does not depend on this running: an application past its expiry already
   * reads EXPIRED and cannot be approved. What the sweep does is make the stored state say
   * so, which is what the queue and its counts are read from.
   * `APPLICATION_EXPIRY_INTERVAL_SECONDS=0` disables it for deployments that sweep from cron.
   */
  private startApplicationExpiry(): void {
    const seconds = Number(process.env.APPLICATION_EXPIRY_INTERVAL_SECONDS ?? 3600);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.applicationTimer = setInterval(() => {
      void this.deps
        .expireApplications()
        .then((n) => {
          recordJobSuccess('application_expiry');
          if (n > 0) this.log.log(`Applications: marked ${n} as expired`);
        })
        .catch((e) => this.log.warn(`Applications: expiry sweep failed: ${(e as Error).message}`));
    }, seconds * 1000);
    this.applicationTimer.unref?.();
  }

  /**
   * Remove the evidence kept for a referral once its period has ended (ADR-0016).
   *
   * Correctness does not depend on this running: lapsed evidence is never used or shown. What
   * the sweep does is make the stored state agree, so that evidence about a person the
   * register could not name is not held a day longer than the jurisdiction said.
   * `REFERRAL_EVIDENCE_PURGE_INTERVAL_SECONDS=0` disables it for deployments that sweep from
   * cron.
   */
  private startReferralEvidencePurge(): void {
    const seconds = Number(process.env.REFERRAL_EVIDENCE_PURGE_INTERVAL_SECONDS ?? 3600);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.referralEvidenceTimer = setInterval(() => {
      void this.deps
        .purgeReferralEvidence()
        .then((n) => {
          recordJobSuccess('referral_evidence_purge');
          if (n > 0) this.log.log(`Referrals: removed lapsed evidence from ${n} record(s)`);
        })
        .catch((e) => this.log.warn(`Referrals: evidence sweep failed: ${(e as Error).message}`));
    }, seconds * 1000);
    this.referralEvidenceTimer.unref?.();
  }
}
