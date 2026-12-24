# Margin Recovery Agent

A working prototype for Razorpay's AI × PM assignment (Track 1: Recover and Grow with AI). It is a concept, not a Razorpay product.

It reads a small cafe's supplier bills, finds price rises that reduce margin, links them to dishes and drafts one action. The owner approves every action. The next bills and dish sales show whether the action worked.

## Try it

1. Open the site and choose **Asha** (owner).
2. On **Today**, select **Read bill** on the new poultry bill. A third price rise appears.
3. Open **Chicken, boneless**. Compare the options, move the sales slider and approve new prices.
4. Approve the mozzarella and burger bun messages.
5. Select **Demo: move ahead 14 days**. **Results** shows what was recovered and one dish to put back to its old price.
6. In **Bills**, select **Add a bill** to paste your own bill lines or read the sample photo.

| Demo account | Role | Can do |
|---|---|---|
| `asha` | Owner | Approve, reject, undo, change limits and people |
| `ravi` | Manager | Add bills, match names, propose an action |
| `meena` | Accountant | View only |

The password for all three is `margin-demo`. Each visitor gets a separate copy of the cafe. Copies unused for 7 days are deleted.

## What is real and what is simulated

| Part | Status |
|---|---|
| Sign-in, roles, database, API, activity log | Real |
| Unit price, price-rise checks, dish margin, break-even and option values | Real calculations in code (`engine.js`), on sample data |
| Bills, suppliers, dishes and sales | Sample data written for this prototype |
| Reading pasted bill lines | Real. Uses Claude if a key is set, otherwise a word list. The user confirms each match |
| Reading your own photo | Works only if a Claude key is set |
| Reading the sample photo | A stored reading that Claude made earlier |
| Supplier messages and the WhatsApp summary | Drafts and a preview. Nothing is sent |
| Bills and sales after "move ahead 14 days" | Simulated, including how suppliers and customers respond |
| Razorpay Agent Studio, RAY and payment data | Not connected |

## How it works

- **AI** reads bill names and lines. Message drafts use fixed templates in English and Hinglish, filled with figures from the bills.
- **Code** does every calculation. A price rise opens a case only after two bills at the new rate, above the owner's limits, or at once if it breaks an agreed rate.
- **The owner** approves. The server refuses a menu price above the owner's limit, and asks for confirmation when a message has a figure that is not on any bill.

| File | Purpose |
|---|---|
| `server.js` | API, sign-in, roles, approvals, 14-day simulation |
| `engine.js` | Price checks, dish impact, options, fixed-rule comparison |
| `reader.js` | Turns text or a photo into bill lines |
| `drafts.js`, `seed-data.js` | Message templates, sample cafe |
| `db.js` | Postgres if `DATABASE_URL` is set, otherwise SQLite |
| `public/` | The screens. **Developer view** in the footer shows API calls and the API reference |

## Run it

Needs Node 22.13 or later.

```
npm ci
npm start      # http://localhost:3000
npm test
```

| Setting | Use |
|---|---|
| `DATABASE_URL` | Postgres. Without it, data is kept in a local file and is lost when a free host restarts |
| `ANTHROPIC_API_KEY` | Turns on reading by Claude |
| `READS_PER_DAY` | Limit on Claude readings a day. Default 40 |

To deploy on Render, choose **New > Blueprint** and select this repository. `render.yaml` holds the settings.
