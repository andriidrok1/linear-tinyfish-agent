# Customer report: meetergo booking widget loads before cookie consent on their site

Report
Support ticket from a Complianz customer (public thread: https://wordpress.org/support/topic/cannot-block-meetergo-widget/, 2026-06-03): on their site the meetergo booking calendar loads before the visitor gives consent, even though Complianz lists meetergo under Marketing cookies. The suggested wrapper-block workaround did not help.

URL
https://oraise.com/kostenfreier-backup-restore-expertencall-fuer-den-finanzsektor-30-min/

Steps
1. Open the page in a fresh browser session. The cookie banner (Akzeptieren / Ablehnen / Einstellungen) should appear.
2. Do not click anything in the banner yet. Note which categories the banner lists for meetergo.
3. Scroll to the booking section below the title "Backup- & Restore Expertencall für den Finanzsektor".
4. Note whether the meetergo calendar with dates or time slots is visible, or only a placeholder asking for consent.
5. Click "Ablehnen" (deny) in the cookie banner, reload the page and check the booking section again.
Do not pick a date or time and do not fill in any booking form.

Expected
Before consent, and after clicking "Ablehnen", the meetergo calendar does not load: a consent placeholder is shown instead of dates and time slots.

Actual (as reported)
The meetergo calendar loads before consent.

Countries to test
DE
