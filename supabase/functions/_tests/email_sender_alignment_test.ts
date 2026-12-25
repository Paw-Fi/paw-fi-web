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

/**
 * Resend's verdicts on a signed mail whose domain has no DMARC record. The
 * receiving server's header must then name the signer.
 */
const SIGNED = { spf: "pass", dkim: "pass", dmarc: "gray" };

const fromHeader = (value: string, from = SENDER) =>
  checkInboundSender({
    from,
    headers: { "authentication-results": value },
    authentication: SIGNED,
  });

Deno.test(
  "email sender: a signature counts only for the domain of the From address",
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
        "only SPF of the From domain: the sender can write that header",
        received({ mailFrom: SENDER, dkim: ["fail header.i=@example.com"] }),
        "unaligned",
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
    ];
    for (const [what, header, expected] of cases) {
      assertEquals(fromHeader(header), expected, what);
    }
  },
);

Deno.test("email sender: failed or missing results never pass", () => {
  const results = [
    received({
      spf: "softfail",
      dkim: ["fail header.i=@example.com"],
      dmarc: "fail header.from=example.com",
    }),
    "mx.test; none",
    // Checks that say nothing about the sender.
    "mx.test; spf=fail smtp.mailfrom=example.com; iprev=pass; helo=pass",
    // Only a comment says pass.
    "mx.test; dkim=fail (was dkim=pass header.d=example.com)",
  ];
  for (
    const headers of [
      undefined,
      null,
      {},
      { subject: "dkim=pass" },
      ...results.map((value) => ({ "authentication-results": value })),
    ]
  ) {
    assertEquals(
      checkInboundSender({ from: SENDER, headers }),
      "failed",
      JSON.stringify(headers),
    );
  }
});

Deno.test(
  "email sender: results of a server on the way, or of two servers, are not enough",
  () => {
    const own = "dkim=pass header.d=example.com";
    assertEquals(
      checkInboundSender({
        from: SENDER,
        headers: { "ARC-Authentication-Results": `i=1; mx.relay.test; ${own}` },
        authentication: SIGNED,
      }),
      "unaligned",
      "a relay's word, which any sender can write",
    );
    assertEquals(
      checkInboundSender({
        from: SENDER,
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
    const receivedOwn = received({ dkim: ["pass header.i=@example.com"] });
    const strangers = received({ dkim: ["pass header.i=@attacker.test"] });
    for (
      const [results, expected] of [
        [[strangers, `amazonses.com; ${own}`], "unaligned"],
        [[`amazonses.com; ${own}`, strangers], "unaligned"],
        [[strangers, own], "unaligned"],
        [own, "unaligned"], // names no server
        // The sender's own mail server may add a value that names none.
        [
          [receivedOwn, "dkim=none (message not signed) header.d=none"],
          "aligned",
        ],
      ] as const
    ) {
      assertEquals(
        checkInboundSender({
          from: SENDER,
          headers: { "authentication-results": results },
          authentication: SIGNED,
        }),
        expected,
        String(results),
      );
    }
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
      [string, Record<string, unknown> | null, string | undefined, string]
    > = [
      [
        "no verdict: the sender may have written every header",
        null,
        genuine,
        "unaligned",
      ],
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
          from: SENDER,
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
    const check = (from: string, domain: string) =>
      fromHeader(`mx.test; dkim=pass header.d=${domain}`, from);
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
        from: "quittung@xn--bcher-kva.example",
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
      ['"a \\"<victim@example.com>\\" b" <x@attacker.test>', "x@attacker.test"],
      // The name leaves a comment or a quote open.
      ["x <victim@example.com> ( <x@attacker.test>", "x@attacker.test"],
      ['x <victim@example.com> " <x@attacker.test>', "x@attacker.test"],
      ["Jörg (: <user@example.com>", SENDER],
      ['5" Disk <user@example.com>', SENDER],
      ["Zoë <3 <user@example.com>", SENDER],
      ["<user@example.com> (<3)", SENDER],
      ["山田 太郎 <user@example.com>", SENDER],
      ["Jane <victim@example.com>, X <x@attacker.test>", "x@attacker.test"],
      ["victim@example.com, x@attacker.test", null],
      ["Undisclosed", null],
      ["", null],
      [undefined, null],
    ];
    for (const [value, expected] of cases) {
      assertEquals(senderAddress(value), expected, String(value));
    }
  },
);

Deno.test(
  "email sender: a From value with any other address confirms nobody",
  () => {
    const check = (from: string, header: unknown = from) =>
      checkInboundSender({
        from,
        headers: { From: header },
        // Passed for the real address, whichever that is.
        authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
      });
    for (
      const from of [
        "Acme <user@example.com>",
        "User@EXAMPLE.com",
        '"user@example.com" <user@example.com>',
        "Jörg (: <user@example.com>",
        'Jane "JJ <user@example.com>',
      ]
    ) {
      assertEquals(check(from), "aligned", from);
      assertEquals(check(SENDER, from), "aligned", from);
    }
    for (
      const from of [
        '"x@attacker.test" <user@example.com>',
        "<x@attacker.test> (<user@example.com>)",
        "x <x@attacker.test>, <user@example.com>",
        "user@example.com, x@attacker.test",
        // The real address inside a comment that the name opened.
        "( <x@attacker.test> ()) <user@example.com> ()",
        "( <x @ attacker.test> ()) <user@example.com> ()",
        "( <user@example.com.attacker.test> ()) <user@example.com> ()",
        "( <other.user@example.com> ()) <user@example.com> ()",
      ]
    ) {
      assertEquals(check(from), "unaligned", from);
      assertEquals(check(SENDER, from), "unaligned", from);
    }
    // The message's own From header names somebody else, or a second one does.
    assertEquals(check(SENDER, "other@example.com"), "unaligned");
    assertEquals(
      check(SENDER, '"<user@example.com>" <x@attacker.test>'),
      "unaligned",
    );
    assertEquals(check(SENDER, [SENDER, "x@attacker.test"]), "unaligned");
    assertEquals(check(SENDER, ["x@attacker.test", SENDER]), "unaligned");
  },
);
