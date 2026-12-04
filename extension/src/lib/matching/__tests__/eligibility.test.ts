import { describe, it, expect } from "vitest"
import {
  isNewArrivalCandidateEligibleForAutofill,
  isStrictDomainMatch,
  shouldSuppressMatch,
} from "../eligibility"
import { domainAffinity, extractETLD } from "../domain-affinity"
import { DOMAIN_ALIASES } from "../scoring-config"

describe("isStrictDomainMatch", () => {
  describe("exact eTLD+1", () => {
    it("passes when host eTLD+1 equals sender eTLD+1", () => {
      expect(isStrictDomainMatch("login.example.com", "example.com")).toBe(true)
    })

    it("passes for compound TLDs (.co.uk)", () => {
      expect(isStrictDomainMatch("login.amazon.co.uk", "amazon.co.uk")).toBe(
        true,
      )
    })

    it("passes for compound TLDs (.com.tr)", () => {
      expect(isStrictDomainMatch("shop.example.com.tr", "example.com.tr")).toBe(
        true,
      )
    })
  })

  describe("alias match", () => {
    it("passes for audited alias (dropboxmail.com → dropbox.com)", () => {
      expect(isStrictDomainMatch("dropbox.com", "dropboxmail.com")).toBe(true)
    })
  })

  describe("rejection", () => {
    it("rejects when senderETLD is undefined", () => {
      expect(isStrictDomainMatch("example.com", undefined)).toBe(false)
    })

    it("rejects when senderETLD is empty string", () => {
      expect(isStrictDomainMatch("example.com", "")).toBe(false)
    })

    it("rejects token-overlap matches (affinity 0.6)", () => {
      // Sanity-check: domainAffinity returns 0.6 when site tokens appear in
      // the subject. The gate must reject this regardless because subject
      // overlap is not domain evidence.
      const a = domainAffinity(
        "github.com",
        "notification.com",
        "GitHub Security Alert",
      )
      expect(a).toBe(0.6)
      // Gate uses (siteHost, senderETLD) — no subject — so the comparison
      // collapses to 0.0 anyway, which is also < 0.9.
      expect(isStrictDomainMatch("github.com", "notification.com")).toBe(false)
    })

    it("rejects unrelated domains", () => {
      expect(isStrictDomainMatch("twitter.com", "mailgun.org")).toBe(false)
    })
  })

  describe("shared-host blocklist", () => {
    it("rejects github.io page", () => {
      // tldts collapses both subdomains to github.io — eTLD+1 match would
      // be unsafe without the blocklist.
      expect(extractETLD("victim.github.io")).toBe("github.io")
      expect(isStrictDomainMatch("victim.github.io", "github.io")).toBe(false)
    })

    it("rejects pages on hosting suffixes known from the public suffix list", () => {
      // None of these is on the explicit blocklist. Two tenants of one
      // suffix share a registrable domain, so a sender under the suffix
      // must not match a page under it.
      for (const host of [
        "tenant.workers.dev",
        "app.herokuapp.com",
        "project.supabase.co",
        "home.duckdns.org",
        "site.onrender.com",
      ]) {
        expect(isStrictDomainMatch(host, extractETLD(host)), host).toBe(false)
      }
    })

    it("rejects user-authored pages that share the owner's registrable domain", () => {
      // A form on docs.google.com is written by anyone, but its
      // registrable domain is the one Google account codes come from.
      expect(isStrictDomainMatch("docs.google.com", "google.com")).toBe(false)
      expect(isStrictDomainMatch("sites.google.com", "google.com")).toBe(false)
      expect(isStrictDomainMatch("script.google.com", "google.com")).toBe(false)
      expect(isStrictDomainMatch("customervoice.microsoft.com", "microsoft.com")).toBe(false)
      expect(isStrictDomainMatch("account.microsoft.com", "microsoft.com")).toBe(true)
      // The owner's own sign-in page is unaffected.
      expect(isStrictDomainMatch("accounts.google.com", "google.com")).toBe(true)
    })

    it("treats a host written with the trailing root dot as the same host", () => {
      expect(isStrictDomainMatch("docs.google.com.", "google.com")).toBe(false)
      expect(isStrictDomainMatch("DOCS.GOOGLE.COM.", "google.com")).toBe(false)
      expect(isStrictDomainMatch("tenant.workers.dev.", "workers.dev")).toBe(false)
      expect(isStrictDomainMatch("victim.github.io.", "github.io")).toBe(false)
      expect(isStrictDomainMatch("accounts.google.com.", "google.com")).toBe(true)
    })

    it("keeps pages on an organisation's own subdomains eligible", () => {
      expect(isStrictDomainMatch("login.example.com", "example.com")).toBe(true)
      expect(isStrictDomainMatch("acme.my.salesforce.com", "salesforce.com")).toBe(true)
      expect(isStrictDomainMatch("www.bbc.co.uk", "bbc.co.uk")).toBe(true)
    })

    it("rejects vercel.app page", () => {
      expect(extractETLD("myapp.vercel.app")).toBe("vercel.app")
      expect(isStrictDomainMatch("myapp.vercel.app", "vercel.app")).toBe(false)
    })

    it("rejects pages.dev page", () => {
      expect(extractETLD("mysite.pages.dev")).toBe("pages.dev")
      expect(isStrictDomainMatch("mysite.pages.dev", "pages.dev")).toBe(false)
    })

    it("rejects appspot.com page", () => {
      expect(extractETLD("myapp.appspot.com")).toBe("appspot.com")
      expect(isStrictDomainMatch("myapp.appspot.com", "appspot.com")).toBe(
        false,
      )
    })

    it("rejects netlify.app page", () => {
      expect(isStrictDomainMatch("mysite.netlify.app", "netlify.app")).toBe(
        false,
      )
    })
  })

  describe("edge cases", () => {
    it("handles localhost match", () => {
      expect(isStrictDomainMatch("localhost", "localhost")).toBe(true)
    })

    it("rejects mismatched localhost vs real sender", () => {
      expect(isStrictDomainMatch("localhost", "example.com")).toBe(false)
    })

    it("returns false for empty pageHost", () => {
      expect(isStrictDomainMatch("", "example.com")).toBe(false)
    })

    it("handles port in pageHost gracefully", () => {
      // hostname doesn't include port, but pageHost may. tldts strips the
      // port via getDomain. Sanity-check the path doesn't crash.
      expect(isStrictDomainMatch("example.com:8080", "example.com")).toBe(true)
    })
  })
})

describe("shouldSuppressMatch", () => {
  describe("flag off", () => {
    it("never suppresses when feature flag is disabled", () => {
      // unknown evidence + unrelated sender + email-only — would suppress
      // if flag were on. Flag off → false.
      expect(
        shouldSuppressMatch(false, "unknown", ["email"], "x.com", "unrelated.com"),
      ).toBe(false)
    })
  })

  describe("evidence", () => {
    it("does not suppress when evidence is positive", () => {
      expect(
        shouldSuppressMatch(true, "positive", ["email"], "x.com", "unrelated.com"),
      ).toBe(false)
    })

    it("does not suppress when evidence is undefined (backward compat = positive)", () => {
      expect(
        shouldSuppressMatch(true, undefined, ["email"], "x.com", "unrelated.com"),
      ).toBe(false)
    })

    it("applies the gate only when evidence is unknown", () => {
      // Same inputs differ only in evidence — unknown should suppress, positive should not.
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "x.com", "unrelated.com"),
      ).toBe(true)
      expect(
        shouldSuppressMatch(true, "positive", ["email"], "x.com", "unrelated.com"),
      ).toBe(false)
    })
  })

  describe("channel set", () => {
    it("does not suppress SMS-only sessions", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["sms"], "x.com", "unrelated.com"),
      ).toBe(false)
    })

    it("does not suppress hybrid email+sms sessions", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email", "sms"], "x.com", "unrelated.com"),
      ).toBe(false)
    })

    it("suppresses email-only when sender mismatches", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "x.com", "unrelated.com"),
      ).toBe(true)
    })
  })

  describe("strict-affinity outcome", () => {
    it("does not suppress when sender eTLD+1 matches page eTLD+1", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "login.example.com", "example.com"),
      ).toBe(false)
    })

    it("does not suppress when sender is in audited alias map", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "dropbox.com", "dropboxmail.com"),
      ).toBe(false)
    })

    it("suppresses when sender is unrelated", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "twitter.com", "mailgun.org"),
      ).toBe(true)
    })

    it("suppresses when senderETLD is missing", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "example.com", undefined),
      ).toBe(true)
    })

    it("suppresses when page is on a shared host", () => {
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "victim.github.io", "github.io"),
      ).toBe(true)
    })
  })

  describe("X TOTP scenario (the bug this gate fixes)", () => {
    it("suppresses match for x.com TOTP page with unrelated email code", () => {
      // Field detected with autocomplete=one-time-code on X TOTP screen.
      // Classifier returned 'unknown' → channelEvidence='unknown'.
      // Polling found a recent unrelated email code from Mailgun.
      // Recency-only matcher accept would normally surface the chip;
      // the gate must suppress it.
      expect(
        shouldSuppressMatch(true, "unknown", ["email"], "x.com", "mailgun.org"),
      ).toBe(true)
    })
  })
})

describe("isNewArrivalCandidateEligibleForAutofill", () => {
  it("allows Google Messages candidates with branded SMS sender labels", () => {
    expect(
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: "ikea.com.tr",
        detectedChannels: ["sms"],
        provider: "google-messages",
        senderETLD: "lkea aile",
        source: "IKEA AILE - No subject",
      }),
    ).toBe(true)
  })

  it("allows Google Messages candidates in hybrid email plus SMS sessions", () => {
    expect(
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: "example.com",
        detectedChannels: ["email", "sms"],
        provider: "google-messages",
        senderETLD: "brand shortcode",
        source: "BRAND - No subject",
      }),
    ).toBe(true)
  })

  it("rejects Google Messages candidates when the page did not expose an SMS context", () => {
    expect(
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: "example.com",
        detectedChannels: ["email"],
        provider: "google-messages",
        senderETLD: "brand shortcode",
        source: "BRAND - No subject",
      }),
    ).toBe(false)
  })

  it("rejects Google Messages candidates when the provider session expired", () => {
    expect(
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: "example.com",
        detectedChannels: ["sms"],
        provider: "google-messages",
        senderETLD: "brand shortcode",
        source: "BRAND - No subject",
        googleMessagesSessionExpired: true,
      }),
    ).toBe(false)
  })

  describe("strict sender match for email candidates", () => {
    const emailCandidate = (
      pageHost: string,
      senderETLD: string | undefined,
      extra: { source?: string; siteMatch?: string } = {},
    ) =>
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: extractETLD(pageHost),
        pageHost,
        detectedChannels: ["email"],
        provider: "imap-bridge",
        senderETLD,
        ...extra,
      })

    it("rejects a sender under a hosting suffix on another tenant's page", () => {
      expect(emailCandidate("attacker.workers.dev", "workers.dev")).toBe(false)
      expect(emailCandidate("attacker.herokuapp.com", "herokuapp.com")).toBe(false)
    })

    it("accepts a sender whose registrable domain equals the page's", () => {
      expect(emailCandidate("example.com", "example.com")).toBe(true)
    })

    it("accepts a subdomain page of the sender's registrable domain", () => {
      expect(emailCandidate("gist.github.com", "github.com")).toBe(true)
    })

    it("accepts audited aliases in both directions", () => {
      expect(emailCandidate("login.live.com", "microsoft.com")).toBe(true)
      expect(emailCandidate("www.dropbox.com", "dropboxmail.com")).toBe(true)
      expect(emailCandidate("www.dropboxmail.com", "dropbox.com")).toBe(true)
    })

    it("rejects a public mailbox domain as the sender of an aliased site", () => {
      // Anyone can send from live.com / outlook.com / hotmail.com, so
      // they are trusted only as the sign-in page, never as the sender.
      expect(emailCandidate("account.microsoft.com", "live.com")).toBe(false)
      expect(emailCandidate("account.microsoft.com", "outlook.com")).toBe(false)
      expect(emailCandidate("www.xbox.com", "hotmail.com")).toBe(false)
    })

    it("rejects a public mailbox sender on that provider's own sign-in page", () => {
      // An exact domain match is no evidence here: the sender could be
      // any holder of a live.com / outlook.com / hotmail.com address.
      expect(emailCandidate("login.live.com", "live.com")).toBe(false)
      expect(emailCandidate("outlook.com", "outlook.com")).toBe(false)
      expect(emailCandidate("www.hotmail.com", "hotmail.com")).toBe(false)
      // The provider's own sending domain still matches.
      expect(emailCandidate("login.live.com", "microsoft.com")).toBe(true)
    })

    it("accepts tarkov.com for an escapefromtarkov.com sender once the alias is audited", () => {
      // The alias pair ships with the extraction package. It is injected
      // here when absent so this test pins the eligibility behaviour
      // independently of the alias table's contents.
      const hadAlias = "tarkov.com" in DOMAIN_ALIASES
      const previous = DOMAIN_ALIASES["tarkov.com"]
      DOMAIN_ALIASES["tarkov.com"] = "escapefromtarkov.com"
      try {
        expect(emailCandidate("www.tarkov.com", "escapefromtarkov.com")).toBe(true)
        expect(emailCandidate("www.escapefromtarkov.com", "tarkov.com")).toBe(true)
      } finally {
        if (hadAlias) {
          DOMAIN_ALIASES["tarkov.com"] = previous
        } else {
          delete DOMAIN_ALIASES["tarkov.com"]
        }
      }
    })

    it("rejects a look-alike page that only shares a token with the sender", () => {
      expect(emailCandidate("evil-github.com", "github.com")).toBe(false)
      expect(
        emailCandidate("evil-github.com", "github.com", {
          source: "noreply@github.com - Your GitHub verification code",
        }),
      ).toBe(false)
    })

    it("rejects subject-only relations regardless of the sender", () => {
      for (const sender of ["github.com", "mailgun.org", "secure-login.com", "login.net"]) {
        expect(
          emailCandidate("secure-login.net", sender, {
            source: `noreply@${sender} - Your login code`,
          }),
        ).toBe(false)
      }
    })

    it("rejects token-overlap matches that were eligible before", () => {
      // Weak (0.6) affinity: the subject mentions the site name. Useful
      // for ranking in the popup, never enough to reach the page.
      expect(
        domainAffinity("github.com", "notification.com", "GitHub Security Alert"),
      ).toBe(0.6)
      expect(
        emailCandidate("github.com", "notification.com", {
          source: "GitHub Security Alert",
        }),
      ).toBe(false)
    })

    it("rejects unrelated senders", () => {
      expect(
        emailCandidate("twitter.com", "mailgun.org", { source: "Verification code" }),
      ).toBe(false)
    })

    it("rejects candidates without a sender domain, even when a link domain matches", () => {
      expect(emailCandidate("example.com", undefined)).toBe(false)
      expect(emailCandidate("example.com", "")).toBe(false)
      expect(
        emailCandidate("example.com", undefined, { siteMatch: "example.com" }),
      ).toBe(false)
    })

    it("rejects pages on shared hosting suffixes", () => {
      expect(emailCandidate("victim.github.io", "github.io")).toBe(false)
      expect(emailCandidate("myapp.vercel.app", "vercel.app")).toBe(false)
    })

    it("applies the same rule in hybrid email plus SMS sessions", () => {
      expect(
        isNewArrivalCandidateEligibleForAutofill({
          siteETLD: "github.com",
          detectedChannels: ["email", "sms"],
          provider: "imap-bridge",
          senderETLD: "notification.com",
          source: "GitHub Security Alert",
        }),
      ).toBe(false)
      expect(
        isNewArrivalCandidateEligibleForAutofill({
          siteETLD: "github.com",
          detectedChannels: ["email", "sms"],
          provider: "imap-bridge",
          senderETLD: "github.com",
        }),
      ).toBe(true)
    })
  })

  it("preserves legacy SMS-only persisted candidates without provider metadata", () => {
    expect(
      isNewArrivalCandidateEligibleForAutofill({
        siteETLD: "ikea.com.tr",
        detectedChannels: ["sms"],
        source: "IKEA AILE - No subject",
      }),
    ).toBe(true)
  })
})
