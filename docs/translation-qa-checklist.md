# Translation QA Checklist — SmartBuy AI i18n (Cycle 5, M-111)

## Status

- 20 UI languages ship in `lib/i18n/locales/` (see `lib/i18n.ts` header).
- The original 8 languages are functional chrome strings written for
  the feature, not professionally reviewed copy.
- The 12 S5#12 languages — ar, zh, ja, ko, hi, bn, nl, sv, pl, ru,
  id, vi — are **machine translations**, labelled "auto-translated"
  in the UI (`lib/region.ts` `AUTO_TRANSLATED_LANGUAGES`). The label
  stays until a human review lands for that language.
- **Human review itself is owner-gated**: it needs a qualified
  reviewer per language (a service / hiring decision, not a code
  change). This checklist is the workflow the review follows; no
  language loses its "auto-translated" label until its row below is
  signed off.

## Priority order

1. **Urdu (ur)** — the user's language; review first.
2. Arabic (ar), Hindi (hi), Bengali (bn) — large audiences, RTL /
   script coverage (ar) and South-Asian reach.
3. The remaining 8 machine-translated languages (zh, ja, ko, nl, sv,
   pl, ru, id, vi), in any order the owner chooses.

## Per-language review steps

For each language, the reviewer (a fluent speaker of that language,
not the machine-translation author) works through `lib/i18n/locales/<lang>.ts`:

1. **Key parity first** — the file must define exactly the same
   `DictKey` set as English (167 keys; the i18n parity test
   `tests/i18n-20-languages.test.ts` enforces this). Never add, drop,
   or rename a key during review; fix wording only.
2. **Read every string in context** — open the pages the strings
   appear on (header nav, hero, search placeholder, Buy / Where to
   Buy / stock labels, region banner, footer, newsletter, homepage
   headings, tool headings, dashboard strings, product-detail
   section headings). A string that is grammatical alone can be
   wrong in context (wrong formality, wrong noun for the UI slot).
3. **Tone + formality** — SmartBuy addresses shoppers directly and
   plainly. Flag strings that read as formal, archaic, or
   machine-literal; rewrite them in the register a local shopper
   would expect.
4. **No invented meaning** — a translation must not promise what the
   English does not (no "live" price, no "verified" claim, no free
   shipping / guarantee the English never states). Flag any such
   drift.
5. **Script + font check** — confirm the strings render in the
   shipped font stack (`app/layout.tsx` Inter subsets cover latin,
   latin-ext, cyrillic, vietnamese; ar, zh, ja, ko, hi, bn fall back
   to system fonts). Report glyphs that render as boxes or tofu;
   do not work around it by transliterating into Latin script.
6. **Legal lines stay English** — the Amazon Associates sentence
   ("As an Amazon Associate, I earn from qualifying purchases.") and
   the copyright line are intentionally untranslated (footer comment
   in `components/layout/site-footer.tsx`). Never translate them.
7. **Placeholders intact** — strings with `{name}` / numbers / URLs
   keep the placeholder exactly; a dropped placeholder breaks the
   render.

## Sign-off record

Copy this table into the review PR / owner note and fill one row per
language. A language is "reviewed" only when its row is complete.

| Language | Reviewer | Date | Keys checked (of 167) | Issues found | Label removed? |
|----------|----------|------|-----------------------|--------------|----------------|
| ur | | | | | No — remove from `AUTO_TRANSLATED_LANGUAGES` only after this row |
| ar | | | | | |
| hi | | | | | |
| bn | | | | | |
| zh | | | | | |
| ja | | | | | |
| ko | | | | | |
| nl | | | | | |
| sv | | | | | |
| pl | | | | | |
| ru | | | | | |
| id | | | | | |
| vi | | | | | |

## After a language is reviewed

1. Update that locale file with the reviewed wording (wording only —
   never change the key set).
2. Remove the language from `AUTO_TRANSLATED_LANGUAGES` in
   `lib/region.ts` so the UI stops labelling it auto-translated.
3. Run the i18n suite (`tests/i18n-20-languages.test.ts`,
   `tests/phase5-5-i18n-lazy-load.test.ts`) and `npx tsc --noEmit`.
4. Record the reviewer + date in the table above (kept in this file).
