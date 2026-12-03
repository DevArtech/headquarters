---
name: order-lunch
description: Order the operator's lunch from Nth Cafe (delivery.zipthruordering.com) for pickup, through a pilot on a throwaway Windows session. Use when the operator asks to order lunch, their main lunch or their usual, or anything else from that café.
---

# Order lunch from Nth Cafe

A pilot on a fresh Windows session signs in, builds the order, gets the card filled after the operator approves on their phone, and pays once. This spends real money, so run it only on the operator's word for this order.

## Before starting

Settle these, and ask only for what's missing:

- **Items.** "My main lunch" or "my usual" means the default in `lunch.sh`: a half deli made to order on sliced sourdough, with mayo, cheddar, pepperoncini, ham and salami, toasted, plus a side of curly fries. Anything else goes in a file, one item per line, and takes the place of the default.
- **Pickup time.** Ask every time; it isn't part of the main lunch. It has to be in the future, and the list only has set times such as 11:30, 11:40 and 11:50.
- **Card.** Always the Amex, ending 1009. **Never the Visa:** the site rejects its zip code, and that can't be corrected.

Check with `credentials_list` that "Amex" and "Nth Cafe Delivery Website" are still there. Say the items, time and card in a sentence, then start.

## Running it

```sh
S=.claude/skills/order-lunch/lunch.sh
$S start "11:40 AM"                # the main lunch
$S start "11:40 AM" items.txt      # anything else
$S status                          # one line, then the log's tail
$S stop                            # stops the pilot, leaves the session
$S close                           # deletes the session and its censor state
```

`start` takes about 90 seconds to bring the session up and returns once it's building; the pilot starts itself when the browser is ready. Straight after it, open both canvas windows with `canvas_open`, a `desktop` window and a `pilotlog` window, both with session `lunch`. Then watch for the end with a background command:

```sh
$S wait
```

Tell the operator to expect the card approval on their phone. It usually comes within a few minutes, and they have two minutes to tap it. Holding off on the tap stops the payment.

## Afterwards

Report what the pilot says happened, from its report and not from what was intended: whether it went through, the items and the total. The site shows "Your order has been processed" with no order number, and **never shows the pickup time again after START**, so say the time was selected, not that it's confirmed; the confirmation email is where to check.

Then ask whether to close the session, and run `close` when they say so. Sessions are thrown away after use.

## If something goes wrong

- **Changing course mid-run.** The pilot can't take new instructions while it runs. If the operator spots a mistake, run `stop` at once, then `start --resume` with the correction in a file; it continues on the same session and the first line of the goal tells it to look at the screen first. Only the pilot restarts.
- **"Unable to process your order".** The pilot has been told to stop and not press Pay again. Don't retry until the operator has said whether they were charged.
- **"Not accepting orders" or "no items are currently available".** The store is closed or the pickup time is too soon. It said so at 4:30 AM and 8:30 PM, and for a pickup time minutes away at 10:16 AM; a later time worked at 10:40 AM.
- **A login failure** after the fill reported success: stop, and don't retry more than once, as the account could lock. The page once lost the password just after it was filled.
- **Clicks landing on the wrong thing.** The page lags behind the screen. The goal already tells the pilot to wait and check after every click. A pistou slipped onto a sandwich this way, which is why the goal has the pilot read back every option before checkout.

## Pitfalls for whoever runs this

- Only ever one pilot on a session. Two at once fight over the screen, so never leave a background waiter that could start a second; `lunch.sh` keeps a PID file for this reason and refuses to start while one is alive.
- Never `pkill -f` or `pgrep -f` a pattern that also appears in your own command: your own shell matches and dies. That's why the script holds exact PIDs.
- Start long-lived things detached with `setsid nohup`, because a Headquarters restart kills anything attached to the brain. Long foreground waits have been killed too.
- See `docs/desktop-censor.md`, `docs/credentials.md` and `docs/pilot-log.md`. The pilot's tools and runner live in `~/cua-win`, outside the repository.
