# Fonts

`NotoSans-Regular.ttf` and `NotoSans-Bold.ttf` are embedded in the printed ID document when a
jurisdiction prints it as PDF (`idDocument.format: pdf`) and names no font of its own. A PDF
has to carry the shapes of the letters it prints, and the fonts every PDF reader has built in
cover Latin-1 only; these cover Latin, including the hooked and dotted letters Hausa, Yoruba
and Igbo names use, Greek and Cyrillic.

They are not this project's work and are not under its licence.

| | |
| --- | --- |
| Font | Noto Sans, version 2.015 |
| Copyright | 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic) |
| Licence | SIL Open Font License, Version 1.1: [`OFL.txt`](OFL.txt) |
| Source | https://github.com/notofonts/notofonts.github.io, `fonts/NotoSans/hinted/ttf/` |

The files are unmodified. Their SHA-256:

```
478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823  NotoSans-Regular.ttf
1df075a380fc7cb898acf64c1f7b3b4dd780de3caa860178bf929de35817a913  NotoSans-Bold.ttf
```

A jurisdiction whose names are written in a script these do not cover sets `idDocument.font`
(and optionally `idDocument.fontBold`) to a font that does. A document is refused, never set
wrongly, when its font has no shape for a character it would print.
