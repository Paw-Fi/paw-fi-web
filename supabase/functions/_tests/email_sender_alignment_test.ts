/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  checkInboundSender,
  senderAddress,
} from "../shared/email-sender-alignment.ts";

const SENDER = "user@example.com";

/** The results as the receiving server (Amazon SES) writes them. */
function received(params: {
  spf?: string;
  mailFrom?: string;
  dkim?: string[];
  dmarc?: string;
}): string {
  return [
    "amazonses.com",
    ` spf=${
      params.spf ?? "pass"
    } (spfCheck: domain of _spf.relay.test designates 203.0.113.9 as permitted sender) client-ip=203.0.113.9`,
    ` envelope-from=${params.mailFrom ?? "bounce@relay.test"}`,
    " helo=mail.relay.test",
    ...(params.dkim ?? []).map((result) => ` dkim=${result}`),
    ...(params.dmarc ? [` dmarc=${params.dmarc}`] : []),
    "",
  ].join(";");
}

const fromHeader = (value: string, senderEmail = SENDER) =>
  checkInboundSender({
    senderEmail,
    headers: { "authentication-results": value },
  });

Deno.test(
  "email sender: a passing check counts only for the domain of the From address",
  () => {
    const cases: Array<[string, string, string]> = [
      // [what, header, expected]
      [
        "SPF, DKIM and DMARC of the From domain",
        received({
          mailFrom: SENDER,
          dkim: ["pass header.i=@example.com"],
          dmarc: "pass header.from=example.com",
        }),
        "aligned",
      ],
      [
        "only DKIM of the From domain (a forwarded mail)",
        received({ spf: "fail", dkim: ["pass header.i=@example.com"] }),
        "aligned",
      ],
      [
        "only SPF of the From domain",
        received({ mailFrom: SENDER, dkim: ["fail header.i=@example.com"] }),
        "aligned",
      ],
      [
        "header.d, folded over lines, spaces around the equals sign",
        "mx.test;\r\n\tdkim = pass (2048-bit key)\r\n\t header.d=Example.COM header.s=s1",
        "aligned",
      ],
      [
        "DMARC of another From domain",
        "mx.test; dkim=pass header.d=relay.test; dmarc=pass header.from=mail.example.com",
        "unaligned",
      ],
      [
        "an empty envelope sender",
        "mx.test; spf=none; envelope-from=; dkim=pass header.i=@example.com",
        "aligned",
      ],
      [
        "one of several signatures is the From domain's",
        received({
          dkim: ["pass header.i=@relay.test", "pass header.i=@example.com"],
        }),
        "aligned",
      ],
      [
        "the sender's own domain passes everything",
        received({
          mailFrom: "x@attacker.test",
          dkim: ["pass header.i=@attacker.test"],
          dmarc: "pass header.from=attacker.test",
        }),
        "unaligned",
      ],
      [
        "a pass that names no domain",
        "mx.test; spf=pass; dkim=pass",
        "unaligned",
      ],
      [
        "a subdomain signs: only the server's DMARC result knows organisations",
        received({ dkim: ["pass header.i=@mail.example.com"] }),
        "unaligned",
      ],
      [
        "the parent domain signs",
        received({ dkim: ["pass header.i=@com"] }),
        "unaligned",
      ],
      [
        "a domain that only ends the same",
        received({ dkim: ["pass header.i=@notexample.com"] }),
        "unaligned",
      ],
      [
        "the From domain in another place of the result",
        "mx.test; spf=pass smtp.mailfrom=x@attacker.test smtp.helo=example.com; dkim=pass header.d=attacker.test header.b=example.com",
        "unaligned",
      ],
      [
        "the From domain in a comment",
        "mx.test; dkim=pass (header.d=example.com) header.d=attacker.test",
        "unaligned",
      ],
      [
        "the domain of another check",
        "mx.test; dkim=pass; x-auth=pass header.d=example.com",
        "unaligned",
      ],
      [
        "a mailbox of the From domain inside a quoted name",
        'mx.test; spf=pass smtp.mailfrom="a; dkim=pass header.d=example.com; b"@attacker.test',
        "unaligned",
      ],
      [
        "DMARC of the From domain failed",
        "mx.test; dmarc=fail header.from=example.com; dkim=pass header.d=example.com",
        "unaligned",
      ],
      [
        "nothing passed",
        received({
          spf: "softfail",
          dkim: ["fail header.i=@example.com"],
          dmarc: "fail header.from=example.com",
        }),
        "failed",
      ],
      ["not checked", "mx.test; none", "failed"],
      [
        "only checks that say nothing about the sender",
        "mx.test; spf=fail smtp.mailfrom=example.com; iprev=pass; helo=pass",
        "failed",
      ],
      [
        "only a comment says pass",
        "mx.test; dkim=fail (was dkim=pass header.d=example.com)",
        "failed",
      ],
    ];
    for (const [what, header, expected] of cases) {
      assertEquals(fromHeader(header), expected, what);
    }
    assertEquals(
      fromHeader(
        "mx.test; dkim=pass header.d=example.com; dmarc=pass header.from=mail.example.com",
        "user@mail.example.com",
      ),
      "aligned",
      "the server's DMARC result knows the organisation",
    );
  },
);

Deno.test("email sender: missing results never pass", () => {
  for (const headers of [undefined, null, {}, { subject: "dkim=pass" }]) {
    assertEquals(
      checkInboundSender({ senderEmail: SENDER, headers }),
      "failed",
    );
  }
});

Deno.test(
  "email sender: results of a server on the way, or of two servers, are not enough",
  () => {
    const own = "dkim=pass header.d=example.com";
    assertEquals(
      checkInboundSender({
        senderEmail: SENDER,
        headers: { "ARC-Authentication-Results": `i=1; mx.relay.test; ${own}` },
      }),
      "unaligned",
      "a relay's word, which any sender can write",
    );
    assertEquals(
      checkInboundSender({
        senderEmail: SENDER,
        headers: {
          "Received-SPF":
            `Pass (sender SPF authorized) identity=mailfrom; envelope-from=${SENDER}`,
        },
      }),
      "unaligned",
    );
    // The sender may have written one of them; nothing says which.
    assertEquals(
      fromHeader(`${received({ dkim: ["none"] })} mx.test; ${own}`),
      "unaligned",
    );
    assertEquals(
      checkInboundSender({
        senderEmail: SENDER,
        headers: {
          "authentication-results": [received({}), `amazonses.com; ${own}`],
        },
      }),
      "unaligned",
    );
  },
);

Deno.test(
  "email sender: the provider's own verdicts decide, not what the message's headers claim",
  () => {
    const genuine = received({
      mailFrom: SENDER,
      dkim: ["pass header.i=@example.com"],
    });
    const cases: Array<
      [string, Record<string, unknown>, string | undefined, string]
    > = [
      [
        "DMARC passed",
        { spf: "fail", dkim: "gray", dmarc: "pass" },
        undefined,
        "aligned",
      ],
      [
        "the From domain signed it and has no DMARC record",
        { spf: "pass", dkim: "pass", dmarc: "gray" },
        genuine,
        "aligned",
      ],
      [
        "gray also stands for several From addresses, so the header must name the signer",
        { spf: "pass", dkim: "pass", dmarc: "gray" },
        received({ dkim: ["pass header.i=@attacker.test"] }),
        "unaligned",
      ],
      [
        "SPF says nothing about the From domain",
        { spf: "pass", dkim: "gray", dmarc: "gray" },
        received({ mailFrom: SENDER }),
        "unaligned",
      ],
      [
        "a forged header next to a failed DMARC",
        { spf: "pass", dkim: "pass", dmarc: "fail" },
        genuine,
        "unaligned",
      ],
      [
        "only the header claims a pass",
        { spf: "fail", dkim: "gray", dmarc: "fail" },
        genuine,
        "unaligned",
      ],
      [
        "nothing passed",
        { spf: "fail", dkim: "processing_failed", dmarc: "unknown" },
        received({ spf: "fail" }),
        "failed",
      ],
    ];
    for (const [what, authentication, header, expected] of cases) {
      assertEquals(
        checkInboundSender({
          senderEmail: SENDER,
          headers: header ? { "authentication-results": header } : {},
          authentication,
        }),
        expected,
        what,
      );
    }
  },
);

Deno.test(
  "email sender: internationalised domains are compared as DNS names",
  () => {
    const check = (senderEmail: string, domain: string) =>
      fromHeader(`mx.test; dkim=pass header.d=${domain}`, senderEmail);
    assertEquals(
      check("quittung@bücher.example", "xn--bcher-kva.example"),
      "aligned",
    );
    assertEquals(
      check("quittung@xn--bcher-kva.example", "BÜCHER.example"),
      "aligned",
    );
    assertEquals(
      check("領収書@例え.テスト", "xn--r8jz45g.xn--zckzah"),
      "aligned",
    );
    assertEquals(
      checkInboundSender({
        senderEmail: "quittung@xn--bcher-kva.example",
        headers: { from: "Bücherei <quittung@bücher.example>" },
        authentication: { dmarc: "pass" },
      }),
      "aligned",
    );
    // A Cyrillic "а" is another domain.
    assertEquals(check("user@example.com", "ex\u0430mple.com"), "unaligned");
    assertEquals(check("user@ex\u0430mple.com", "example.com"), "unaligned");
  },
);

Deno.test(
  "email sender: the From address is the mailbox, never the display name",
  () => {
    const cases: Array<[unknown, string | null]> = [
      ["user@example.com", SENDER],
      ["Acme <User@Example.com>", SENDER],
      ['"Doe, Jane (home)" <user@example.com> (via phone)', SENDER],
      ['"<victim@example.com>" <x@attacker.test>', "x@attacker.test"],
      ['"victim@example.com" <x@attacker.test>', "x@attacker.test"],
      ["victim@example.com <x@attacker.test>", "x@attacker.test"],
      ["<x@attacker.test> (<victim@example.com>)", "x@attacker.test"],
      ['"a \\"<victim@example.com>\\" b" <x@attacker.test>', "x@attacker.test"],
      ["victim@example.com, x@attacker.test", null],
      ["Jane <victim@example.com>, X <x@attacker.test>", null],
      ["山田 太郎 <user@example.com>", SENDER],
      ["Undisclosed", null],
      ["", null],
      [undefined, null],
    ];
    for (const [value, expected] of cases) {
      assertEquals(senderAddress(value), expected, String(value));
    }

    // The message's own From header must be the address the account was found by.
    const check = (from: string) =>
      checkInboundSender({
        senderEmail: SENDER,
        headers: { From: from },
        authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
      });
    assertEquals(check("Acme <user@example.com>"), "aligned");
    assertEquals(check("User@EXAMPLE.com"), "aligned");
    assertEquals(check("other@example.com"), "unaligned");
    assertEquals(check('"<user@example.com>" <x@attacker.test>'), "unaligned");
    assertEquals(check("user@example.com, x@attacker.test"), "unaligned");
  },
);
