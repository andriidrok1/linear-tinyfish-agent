# Relay Premium page shows only "Join the waitlist" and no price. Reproduce from US vs Australia

Report
Two public reviews say the Firefox Relay Premium page shows only "Join the Waitlist"
buttons and no price:
- https://yeymail.com/blog/firefox-relay-limits (checked 2026-08-14)
- https://dbotmaker.io/review/firefox-relay (checked November 2026)
Neither says which country they checked from.

Relay's own runtime API says Premium is sold in the US ($1.99/mo) and Germany (€1.99/mo),
and not in Australia or Japan:
https://relay.firefox.com/api/v1/runtime_data
The FAQ lists the same countries: https://relay.firefox.com/faq/
Related: mozilla/fx-private-relay#6262 (user asks why Australia is excluded).

URL
https://relay.firefox.com/premium/

Steps
1. Open https://relay.firefox.com/premium/ in a fresh browser session.
2. Wait for the page to finish loading (prices load client-side).
3. Scroll to the plans table ("Protect your identity (and your inbox) with Firefox Relay").
4. For each paid plan (Email protection, Email & phone protection, Add VPN protection),
   note the price and currency, and whether the button says "Get…" or "Join the Waitlist".
5. Switch between monthly and yearly billing if a toggle is shown, and note both prices.
6. Read the "Relay Premium is available in…" sentence on the page.
Do not click any purchase or waitlist button and do not fill in any form.

Expected
- US: prices shown for all three paid plans, buttons let you subscribe.
- Germany: price in EUR for Email protection; phone and VPN plans may be waitlist-only
  (phone masking is US/CA/PR only).
- Australia: waitlist only, no prices. This is by design: Relay Premium is not sold
  in Australia, so a waitlist there is expected behavior, not the bug.

Actual (as reported)
Waitlist buttons and no price, country unknown. It only counts as the bug where Premium is sold.

Countries to test
US, AU. Follow-up: DE.

Report back per country: verdict (reproduced / not reproduced / expected by design),
the price and currency or "no price", button labels, number of steps, run cost.
