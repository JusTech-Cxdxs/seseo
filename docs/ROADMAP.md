# What is built, and what comes next

Everything in the README is in this repository and covered by tests. These are the next steps, in the
order we expect to build them. None of them is claimed as working today.

| Next | Why | Notes |
|---|---|---|
| Paystack dedicated virtual accounts per customer | Bank transfers reconcile themselves: no receipt to check, no fake alerts | Needs the customer's consent; some business categories need BVN validation first |
| Voice notes | Many Nigerian customers send voice notes | Download through the WhatsApp media API, transcribe, answer; consider Nigeria's N-ATLaS model for local languages |
| Broadcasts | The table and segments exist; sending is not built | Marketing templates only, consent only, show the naira cost before sending |
| Meta embedded sign-up | Connect WhatsApp in one click instead of pasting ids and tokens | Needs Meta Tech Provider status |
| Contact summaries by the model | Keep `contacts.summary` fresh after each conversation | Today the summary is set by people or imports |
| Proforma invoices and bank pre-qualification for vehicle sales | Dealers asked for it | Today the agent hands these to a person |
| Usage limits per plan | Plans list monthly reply allowances; usage is counted (`usage` table) but not yet enforced | |
| Read replica for reports | When the brief and analytics grow | Brief queries are already isolated in `src/lib/brief.ts` |
| Mobile app for owners | Push notifications for hand-overs and the brief | The dashboard already works on phones |
