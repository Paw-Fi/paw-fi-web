import { actor, unwrap } from "./actors.mjs";

const user = await actor();
unwrap(await user.client.from("expenses").insert([
  {
    user_id: user.id, date: "2026-10-04", amount_cents: 1234,
    currency: "EUR", category: "groceries", account_id: null, type: "expense",
  },
  {
    user_id: user.id, date: "2026-10-04", amount_cents: 2025, type: "income",
    currency: "EUR", category: "salary", account_id: null,
  },
  {
    user_id: user.id, date: "2026-10-04", amount_cents: 2500,
    currency: "USD", category: "groceries", account_id: null, type: "expense",
  },
]));
console.log(JSON.stringify({ email: user.email, password: user.password }));
