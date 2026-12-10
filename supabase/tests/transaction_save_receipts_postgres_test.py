"""Run with python3 and PostgreSQL binaries on PATH or with PG_BINDIR set.

Starts a disposable socket-only server. Never connects to a configured database.
"""

import json
import os
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MIGRATIONS = ROOT.parent / "migrations"
OWNER, OTHER, SPACE = (str(uuid.uuid4()) for _ in range(3))


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


class TransactionSaveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="save-pg-", dir="/tmp")
        cls.addClassCleanup(temp.cleanup)
        bindir = (
            Path(os.environ["PG_BINDIR"])
            if "PG_BINDIR" in os.environ
            else Path(
                subprocess.check_output(["pg_config", "--bindir"], text=True).strip()
            )
        )
        cls.psql = str(bindir / "psql")
        data = Path(temp.name) / "data"
        subprocess.run(
            [
                bindir / "initdb",
                "-D",
                data,
                "-A",
                "trust",
                "-U",
                "fixture",
                "--no-locale",
                "--encoding=UTF8",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        ctl = [str(bindir / "pg_ctl"), "-D", str(data)]
        subprocess.run(
            ctl
            + [
                "-l",
                str(Path(temp.name) / "server.log"),
                "-o",
                f"-c listen_addresses='' -k {temp.name} -p 5457",
                "-w",
                "start",
            ],
            check=True,
        )
        cls.addClassCleanup(
            subprocess.run, ctl + ["-m", "immediate", "-w", "stop"], check=True
        )
        cls.connect = [
            cls.psql,
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            temp.name,
            "-p",
            "5457",
            "-U",
            "fixture",
            "-d",
            "postgres",
        ]
        cls.sql((ROOT / "fixtures/transaction-save-receipts.sql").read_text())
        cls.sql(
            (
                MIGRATIONS
                / "20260804110000_atomic_household_transaction_split_create.sql"
            ).read_text()
        )
        wrapper = (
            MIGRATIONS / "20261007130000_ai_merchant_auto_resolution_block.sql"
        ).read_text()
        cls.sql(
            wrapper.split(
                "create or replace function public.prepare_merchant_auto_resolution_block"
            )[0]
        )
        cls.sql(
            f"insert into auth.users values ('{OWNER}'),('{OTHER}'); insert into household_members(household_id,user_id) values ('{SPACE}','{OWNER}')"
        )
        cls.sql(f"""insert into expenses(user_id,amount_cents,currency,idempotency_key,deleted_at) values
          ('{OWNER}',14600,'INR','legacy',null),('{OWNER}',14600,'INR','ambiguous',null),
          ('{OWNER}',14600,'INR','ambiguous',now())""")
        check = cls.sql(
            (ROOT / "transaction_save_duplicates_preflight.sql").read_text()
        )
        if "ambiguous|2|1|" not in check or "legacy" in check:
            raise AssertionError(check)
        cls.sql(
            (MIGRATIONS / "20261127120000_transaction_save_receipts.sql").read_text()
        )

    @classmethod
    def sql(cls, sql, check=True):
        proc = subprocess.run(
            cls.connect,
            input=sql,
            text=True,
            capture_output=True,
            check=False,
            timeout=15,
        )
        if check and proc.returncode:
            raise AssertionError(proc.stderr)
        return proc.stdout.strip() if check else proc

    def request(
        self,
        key,
        actor=OWNER,
        amount=14600,
        currency="INR",
        kind="expense",
        scope=None,
        lines=None,
        lookup=False,
    ):
        intent = {
            "kind": kind,
            "amount_cents": amount,
            "currency": currency,
            "date": "2026-11-21",
            "household_id": scope,
            "account_id": None,
            "is_recurring": False,
        }
        args = [actor, key, json.dumps(intent)]
        name = "lookup_transaction_save_v1"
        if not lookup:
            name = "create_transaction_save_v1"
            row = {
                "id": str(uuid.uuid4()),
                "user_id": actor,
                "idempotency_key": key,
                "type": kind,
                "date": intent["date"],
                "amount_cents": amount,
                "currency": currency,
                "household_id": scope,
            }
            group = (
                {
                    "id": str(uuid.uuid4()),
                    "household_id": scope,
                    "payer_user_id": actor,
                    "split_type": "equal",
                    "currency": currency,
                    "total_amount_cents": amount,
                }
                if lines
                else None
            )
            args += [
                json.dumps(row),
                json.dumps(group) if group else None,
                json.dumps(lines) if lines else None,
            ]
        return (
            f"select public.{name}("
            + ",".join("NULL" if v is None else literal(v) for v in args)
            + ");"
        )

    def save(self, key, **kwargs):
        return json.loads(self.sql(self.request(key, **kwargs)))

    def test_racing_sessions(self):
        # Hold the winner open and prove that the second backend is actually waiting on its lock.
        for shared in [False, True]:
            for commit in [True, False]:
                with self.subTest(shared=shared, commit=commit):
                    key = f"race-{shared}-{commit}"
                    options = (
                        {"scope": SPACE, "lines": [{"cents": 14600}]} if shared else {}
                    )
                    with subprocess.Popen(
                        self.connect,
                        text=True,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                    ) as winner:
                        winner.stdin.write(
                            "begin;\n" + self.request(key, **options) + "\n"
                        )
                        winner.stdin.flush()
                        first = json.loads(winner.stdout.readline())
                        self.assertEqual(first["outcome"], "created")
                        with subprocess.Popen(
                            self.connect + ["-c", self.request(key, **options)],
                            text=True,
                            stdout=subprocess.PIPE,
                            env={**os.environ, "PGAPPNAME": key},
                        ) as waiter:
                            try:
                                deadline = time.monotonic() + 8
                                while (
                                    self.sql(
                                        f"select count(*) from pg_stat_activity where application_name='{key}' and wait_event_type='Lock'"
                                    )
                                    != "1"
                                ):
                                    self.assertLess(
                                        time.monotonic(),
                                        deadline,
                                        "second connection never blocked",
                                    )
                                    time.sleep(0.02)
                            finally:
                                winner.stdin.write(
                                    ("commit;" if commit else "rollback;") + "\n\\q\n"
                                )
                                winner.stdin.flush()
                            second = json.loads(waiter.communicate(timeout=10)[0])
                        self.assertEqual(
                            second["outcome"], "duplicate" if commit else "created"
                        )
                        self.assertEqual(
                            first["expense"]["id"] == second["expense"]["id"], commit
                        )
                        self.assertEqual(
                            self.sql(
                                f"select count(*) from expenses where idempotency_key='{key}'"
                            ),
                            "1",
                        )
                        if shared:
                            self.assertEqual(
                                self.sql(
                                    f"select count(*) from fixture_lines where expense_id='{second['expense']['id']}'"
                                ),
                                "1",
                            )

    def test_changed_and_deleted_rows(self):
        for kind in ["expense", "income"]:
            key = "lifecycle-" + kind
            saved = self.save(key, kind=kind)["expense"]
            self.sql(
                f"update expenses set amount_cents=19000, household_id='{SPACE}', merchant='Updated' where id='{saved['id']}'"
            )
            for lookup in [False, True]:
                replay = self.save(key, kind=kind, lookup=lookup)
                self.assertEqual(replay["outcome"], "duplicate")
                self.assertEqual(
                    (
                        replay["expense"]["id"],
                        replay["expense"]["amount_cents"],
                        replay["expense"]["household_id"],
                    ),
                    (saved["id"], 19000, SPACE),
                )
            for change in [
                {"amount": 19000},
                {"currency": "USD"},
                {"scope": SPACE},
                {"kind": "income" if kind == "expense" else "expense"},
            ]:
                self.assertEqual(
                    self.save(key, **({"kind": kind} | change))["outcome"], "conflict"
                )
            self.sql(
                f"delete from household_members where user_id='{OWNER}' and household_id='{SPACE}'"
            )
            self.assertEqual(self.save(key, kind=kind), {"outcome": "unavailable"})
            self.sql(
                f"insert into household_members(user_id,household_id) values ('{OWNER}','{SPACE}')"
            )
            self.sql(f"update expenses set deleted_at=now() where id='{saved['id']}'")
            self.assertEqual(self.save(key, kind=kind), {"outcome": "deleted"})
            self.sql(f"delete from expenses where id='{saved['id']}'")
            self.assertEqual(self.save(key, kind=kind), {"outcome": "deleted"})
            self.assertEqual(
                self.save(key, actor=OTHER, kind=kind)["outcome"], "created"
            )

    def test_split_failure_and_scope_revocation(self):
        bad = self.sql(
            self.request("split-retry", scope=SPACE, lines=[{"fail": True}]),
            check=False,
        )
        self.assertIn("simulated split write failure", bad.stderr)
        self.assertEqual(
            self.save("split-retry", scope=SPACE, lookup=True), {"outcome": "missing"}
        )
        self.assertEqual(
            self.sql(
                "select count(*) from expenses where idempotency_key='split-retry'"
            ),
            "0",
        )
        self.assertEqual(
            self.save("split-retry", scope=SPACE, lines=[{"ok": True}])["outcome"],
            "created",
        )
        denied = self.sql(
            self.request("removed", actor=OTHER, scope=SPACE), check=False
        )
        self.assertIn("Requested Space is unavailable", denied.stderr)
        self.assertEqual(
            self.save("removed", actor=OTHER, scope=SPACE, lookup=True),
            {"outcome": "missing"},
        )

    def test_migration_and_old_writer(self):
        self.assertEqual(self.save("ambiguous"), {"outcome": "ambiguous"})
        self.sql("update expenses set amount_cents=999 where idempotency_key='legacy'")
        self.assertEqual(self.save("legacy")["outcome"], "duplicate")
        self.assertEqual(
            self.save("legacy", amount=999), {"outcome": "unverified_legacy"}
        )
        old = f"""set request.headers='{{"x-client-info":"moneko-save-expense"}}';
           insert into expenses(user_id,amount_cents,currency,idempotency_key) values ('{OWNER}',14600,'INR','old');"""
        self.sql(old)
        self.assertEqual(self.save("old")["outcome"], "duplicate")
        self.assertIn(
            "Transaction save key already used", self.sql(old, check=False).stderr
        )
        self.assertEqual(
            self.sql("select count(*) from expenses where idempotency_key='old'"), "1"
        )

    def test_edge_functions(self):
        env = {
            **os.environ,
            "FIXTURE_PSQL": self.psql,
            "FIXTURE_ACTOR": OWNER,
            "FIXTURE_SPACE": SPACE,
            "PGHOST": self.connect[self.connect.index("-h") + 1],
            "PGPORT": "5457",
            "PGUSER": "fixture",
            "PGDATABASE": "postgres",
        }
        proc = subprocess.run(
            [
                "deno",
                "run",
                "--no-lock",
                "--allow-env",
                "--allow-run=" + self.psql,
                "--config",
                str(ROOT.parent / "functions/deno.json"),
                str(ROOT / "fixtures/transaction-save-edge.ts"),
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
            timeout=45,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_account_deletion_and_independent_writers(self):
        disposable = str(uuid.uuid4())
        self.sql(f"insert into auth.users values ('{disposable}')")
        self.assertEqual(self.save("erase-me", actor=disposable)["outcome"], "created")
        self.sql(f"delete from auth.users where id='{disposable}'")
        self.assertEqual(
            self.sql(
                f"select count(*) from transaction_save_receipts where user_id='{disposable}'"
            ),
            "0",
        )
        # Other writers keep their own uniqueness contracts and ordinary unkeyed rows remain valid.
        self.sql(f"""insert into expenses(user_id,amount_cents,idempotency_key,household_id) values
           ('{OWNER}',100,'bank-recurring:separate',null),('{OWNER}',100,'bank-recurring:separate','{SPACE}'),
           ('{OWNER}',100,null,null),('{OWNER}',100,null,null)""")
        self.assertEqual(
            self.sql(
                "select count(*) from expenses where idempotency_key='bank-recurring:separate'"
            ),
            "2",
        )

    def test_permissions(self):
        self.assertIn(
            "permission denied",
            self.sql(
                "set role service_role;delete from transaction_save_receipts",
                check=False,
            ).stderr,
        )
        for role in ["anon", "authenticated"]:
            self.assertIn(
                "permission denied",
                self.sql(
                    "set role " + role + ";" + self.request("x"), check=False
                ).stderr,
            )
            self.assertIn(
                "permission denied",
                self.sql(
                    "set role " + role + ";" + self.request("x", lookup=True),
                    check=False,
                ).stderr,
            )
            self.assertIn(
                "permission denied",
                self.sql(
                    "set role " + role + ";select * from transaction_save_receipts",
                    check=False,
                ).stderr,
            )
        self.assertEqual(
            json.loads(self.sql("set role service_role;" + self.request("service")))[
                "outcome"
            ],
            "created",
        )

    def replay_while_held(self, change, key, commit, **kwargs):
        # One session holds an uncommitted change; a second replays the save and
        # must be seen waiting on its lock before the change is released.
        with subprocess.Popen(
            self.connect, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE
        ) as holder:
            holder.stdin.write("begin;\n" + change + "\nselect 'held';\n")
            holder.stdin.flush()
            self.assertEqual(holder.stdout.readline().strip(), "held")
            app = "replay-" + uuid.uuid4().hex[:12]
            with subprocess.Popen(
                self.connect + ["-c", self.request(key, **kwargs)],
                text=True,
                stdout=subprocess.PIPE,
                env={**os.environ, "PGAPPNAME": app},
            ) as waiter:
                try:
                    deadline = time.monotonic() + 8
                    while (
                        self.sql(
                            f"select count(*) from pg_stat_activity where application_name='{app}' and wait_event_type='Lock'"
                        )
                        != "1"
                    ):
                        self.assertLess(
                            time.monotonic(), deadline, "replay never waited"
                        )
                        time.sleep(0.02)
                finally:
                    holder.stdin.write(
                        ("commit;" if commit else "rollback;") + "\n\\q\n"
                    )
                    holder.stdin.flush()
                return json.loads(waiter.communicate(timeout=10)[0])

    def test_replay_waits_for_concurrent_edit_delete_and_space_change(self):
        expected = {
            ("edit", True): "duplicate",
            ("edit", False): "duplicate",
            ("delete", True): "deleted",
            ("delete", False): "duplicate",
            ("member removal", True): "unavailable",
            ("member removal", False): "duplicate",
        }
        for (name, commit), outcome in expected.items():
            with self.subTest(change=name, commit=commit):
                key = f"held-{name.replace(' ', '-')}-{commit}"
                shared = name == "member removal"
                options = (
                    {"scope": SPACE, "lines": [{"cents": 14600}]} if shared else {}
                )
                first = self.save(key, **options)
                self.assertEqual(first["outcome"], "created")
                expense_id = first["expense"]["id"]
                change = {
                    "edit": f"update public.expenses set amount_cents = 17500 where id = '{expense_id}';",
                    "delete": f"update public.expenses set deleted_at = now() where id = '{expense_id}';",
                    "member removal": f"delete from public.household_members where household_id = '{SPACE}' and user_id = '{OWNER}';",
                }[name]
                try:
                    second = self.replay_while_held(change, key, commit, **options)
                finally:
                    if shared and commit:
                        self.sql(
                            f"insert into public.household_members(household_id,user_id) values ('{SPACE}','{OWNER}')"
                        )
                self.assertEqual(second["outcome"], outcome)
                if outcome == "duplicate":
                    self.assertEqual(second["expense"]["id"], expense_id)
                    self.assertEqual(
                        second["expense"]["amount_cents"],
                        17500 if name == "edit" and commit else 14600,
                    )
                self.assertEqual(
                    self.sql(
                        f"select count(*) from public.expenses where idempotency_key = '{key}'"
                    ),
                    "1",
                )

    def test_read_payloads_carry_only_the_callers_save_keys(self):
        own = self.save("read-own")["expense"]["id"]
        other = self.save("read-other", actor=OTHER)["expense"]["id"]
        unkeyed = self.sql(
            f"insert into public.expenses(user_id,amount_cents,currency) values ('{OWNER}',100,'INR') returning id"
        )
        transfer = f"transfer:{uuid.uuid4()}:in"
        items = json.dumps(
            [
                {"id": own},
                {"id": other, "idempotency_key": "must-not-leak"},
                {"id": unkeyed},
                {"id": transfer},
            ]
        )
        # The reduced fixture has no feed functions; stand-ins return the items.
        self.sql(
            f"""
            create or replace function public.enrich_merchant_identity_items(p jsonb)
              returns jsonb language sql as $$ select p $$;
            create or replace function public.enrich_wallet_transfer_time_items(p jsonb)
              returns jsonb language sql as $$ select p $$;
            create or replace function public.get_mobile_delta_v5(uuid, timestamptz, uuid, integer)
              returns jsonb language sql as $$
              select jsonb_build_object('transactions', {literal(items)}::jsonb, 'next_cursor', 'c') $$;
            create or replace function public.get_user_transactions_page_v5(
              uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
              date, date, integer, date, timestamptz, text)
              returns jsonb language sql as $$
              select jsonb_build_object('items', {literal(items)}::jsonb, 'has_more', false) $$;
            create or replace function public.get_user_analytics(uuid)
              returns json language sql as $$
              select json_build_object('expenses', {literal(items)}::json, 'total', 1) $$;
            """
        )
        self.sql(
            (
                MIGRATIONS / "20261210130000_transaction_save_key_read_payloads.sql"
            ).read_text()
        )
        reads = {
            "delta": (f"select public.get_mobile_delta_v6('{OWNER}')", "transactions"),
            "feed": (
                f"select public.get_user_transactions_page_v6('{OWNER}')",
                "items",
            ),
            "analytics": (
                f"select public.get_user_analytics_v2('{OWNER}')",
                "expenses",
            ),
        }
        for name, (query, field) in reads.items():
            with self.subTest(read=name):
                payload = json.loads(self.sql(query))
                rows = payload[field]
                self.assertEqual(
                    [row["id"] for row in rows], [own, other, unkeyed, transfer]
                )
                self.assertEqual(rows[0]["idempotency_key"], "read-own")
                for row in rows[1:]:
                    self.assertNotIn("idempotency_key", row)
                self.assertEqual(len(payload), 2)
        for role in ["anon", "authenticated"]:
            self.assertIn(
                "permission denied",
                self.sql(
                    f"set role {role};select public.enrich_transaction_save_key_items('[]','{OWNER}')",
                    check=False,
                ).stderr,
            )
        self.assertEqual(
            self.sql(
                f"select public.enrich_transaction_save_key_items(null,'{OWNER}')"
            ),
            "[]",
        )


if __name__ == "__main__":
    unittest.main()
