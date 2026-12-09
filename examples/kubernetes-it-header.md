# Italian homepage header is broken: no nav bar, "Cominciamo!" blocks overlap the title

Report
Reported in https://github.com/kubernetes/website/issues/60091 (2026-12-05): on https://kubernetes.io/it/ at desktop width there is no top navigation bar. Two blocks, "Cominciamo!" and "Documentazione", are rendered across the header, run past the edge of the window, and overlap the title "Orchestrazione di Container in produzione". The English homepage is fine.

URL
https://kubernetes.io/it/

Steps
1. Open https://kubernetes.io/it/ in a desktop-size browser window.
2. Read the items in the top navigation bar.
3. Check whether any block covers or overlaps the title "Orchestrazione di Container in produzione", and whether the text "Cominciamo!" appears in the header.
4. Open the language picker in the navigation bar and note the languages listed.
5. Open https://kubernetes.io/ and compare its top navigation bar with the Italian one.

Expected
The Italian header matches the English one: a navigation bar with Documentazione, Blog, Formazione, the version picker and the language picker (Italiano). Nothing overlaps the title.

Actual (as reported)
No navigation bar; "Cominciamo!" and "Documentazione" blocks overlap the title.

Fixed in
https://github.com/kubernetes/website/pull/60100 (merged 2026-12-06)

Countries
US

Please verify the fix is live on prod.
