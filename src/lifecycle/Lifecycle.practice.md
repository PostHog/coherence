- carry a lexicon change through: A change to the lexicon reaches every place that names the concept before anything uses the new name.
  when: command lexicon apply | edit docs/lexicon.json
  step: write the first sentence as the definition a session needs at a glance; the lexicon has no token ceiling; the start injection presents at most 2,000 tokens of it and decays the least recently named concepts to fit (d-2b4c96a2, d-f0da2f1f)
  step: mark a concept "protected": true only when a human asks for it to stay whole however long the journal goes without naming it
  step: before a reject or a rename, count the findings it would create across the corpus; a word in ordinary use or a language keyword gets a qualifying rename instead of a bare rejection
  step: propose, then apply with because and over; a human ruling carries the human's words with --human, and none is ever invented
  step: declare a new noun before any code, spec, or record uses it
  step: update every concept whose definition or related list names the changed one
  step: rename once, everywhere: files, commands, modules, Scope views, npm scripts, and refuse the old name with a one-line migration
  step: run the vocabulary check
    leaves: lexicon check with 0 rejected names and 0 unknown nouns
  pitfall: rejecting a bare word turned 227 uses of the TypeScript keyword into findings (d-5060eaab, rt-cdcf2a29)
  pitfall: a fixed token ceiling was crossed and trimmed afterwards three times, and once its test was already red for the next session (d-3eb04416, d-7f5b5203, d-beedd69e, u-1c5215fe); the ceiling is gone (d-2b4c96a2)
  pitfall: a rejected alternative of three words or fewer becomes a name the check enforces; write it as a sentence when the word is in ordinary use (d-7c0ecc04)
  pitfall: a rejected name sat in a concept's related list after its concept was renamed (d-572be38e)
  pitfall: new nouns were left undeclared because the lexicon was outside the work order's write scope; escalate rather than leave them (u-de8416b2)
  learned: d-14651cb4, d-3eb04416, rt-cdcf2a29, d-edf80438
  reach: internal
  because: the lexicon is injected into every session, so a change that stops halfway teaches every later session the half; the cascade is the step that was skipped, and each skip cost a retraction after the fact
- harvest practices: A project adopting Coherence finds the methods it already has and keeps each as a candidate practice with its evidence, before the next session has to rediscover them.
  when: explicit
  step: read where method hides: the agent instructions (CLAUDE.md, AGENTS.md), skills, saved memories, contributing and release notes, and the order of the build and release scripts
  step: read the history for what repeats and what broke: the journal if there is one, and the git log for recurring commit shapes, fix-ups, reverts, and restores
  step: for each candidate, find at least one record or commit where the method was done, or where skipping it cost something; a method with no such evidence is a wish, and stays out
  step: rank by how often it recurs and how often it broke; the tacit steps that broke are the ones a practice pays for first
  step: write each beside the spec of the component whose work it governs, with scaffold practice, its pitfalls citing what witnessed them
    leaves: spec --check with 0 problems and each new practice listed as a candidate
  step: replace the procedure where it was found with a pointer to the practice, so the method is written once
  step: record a decision naming the practices written and the candidates left out, with why
    leaves: the decision's id
  pitfall: a review's method and findings sat in a session scratchpad, not the repository, and the next review rebuilt them from nothing (2755a69)
  pitfall: a command reference kept in prose drifted twelve commands behind the code it described (46cacf1)
  pitfall: an append-only store was rewritten by a commit and no check went red; the restore came by hand, later (8a237b5)
  learned: d-861e8319, d-7c0ecc04, f3920ae
  reach: kernel
  because: every project already has practices, kept in heads, scrollback and memory files that no session reliably reads; adoption is the cheapest moment to find them, and a practice found with its evidence starts as a candidate instead of a rule nobody can trace
- adopt Coherence: A project that has just installed Coherence and its hooks reaches a checked first reading of itself: its vocabulary settled, its components and entrances declared, the invariants that matter most witnessed, and every finding it already held baselined.
  when: explicit
  step: confirm the hooks are wired as install would write them: coherence hooks --check --host <claude, codex or antigravity>
    leaves: hooks --check exits 0
  step: make your first message to the user, before any other step, how Coherence works, in your own words and within one screen, from docs/how-coherence-works.md in the installed package (an agent that explained last, beside its questions, left the user watching nothing while it worked): lead with what an invariant is, what must stay true from one version of their system to the next however much the code around it changes, then the five moments of a session and what Coherence does at each, then what a component, a requirement, an enforcement, a refutation, an entrance and a spec gap are, and what a short set of invariants buys them; call each one an invariant, never a rule; say that you will propose the invariants for them to confirm, and invite their questions; put it where the user reads it whole, since some agent hosts fold text written before a question tool into one line
  step: in that same first message, give them Scope to watch while you work: start coherence scope from the project's own folder (the adopted folder in a monorepo), kept running, and give its address; its Home shows the project as its files, and each spec you write gathers its folder's files into a component they can see; only then go on to the config
    leaves: Scope's address in the first message, or that the user declined
  step: write coherence.config.json where the project lives: at the repository root for a whole repository; in a monorepo, in the folder you adopt, after coherence adopt <folder> from the root when the repository keeps a registry (a root config with projects), writing only the keys the folder overrides; name, language (a list when the folder spans Python and TypeScript, the first the primary), the folders that are not this project's code or prose under ignore (vendored code, generated output, fixtures), and, where the project has tests, test with testMatch and testJson, or tests, one setup per runner with its own cwd; a string test command runs under /bin/sh, not the login shell, so check that a file exists before sourcing it; under lexiconSources, the folders and files where the project's words are given their meaning (a knowledge base, a terms document, design docs, even one ignore keeps out) and, only as the user names them, sources outside the repository an agent may read; every key is in docs/config.md in the installed package
  step: settle the vocabulary: coherence lexicon coverage, then declare the terms that carry the project's meaning (the practice settle a domain term)
  step: to settle one part of the project first, name its folders or files: coherence lexicon coverage src/billing docs, and coherence lexicon draft src/billing for its unsettled candidates; each path is relative to the root or absolute inside it, and the config's ignore list still holds inside it
  step: where the repository already declares its module boundaries in a file coherence scaffold import reads (tach.toml today), draft the component specs from it first: coherence scaffold import tach --all prints one draft per module with its dependencies and exposed paths as bullets, and --write creates only the specs that do not exist; fill each placeholder (where tach enforces a drafted facade, the chokepoint is graded checker-choked by tach itself, so its own check is the enforcement), and place the via: tests it prints where the project's tests run
    leaves: the drafted specs, listed by --write as wrote or skipped
  step: declare the components and where work enters them: the entry spec with its trust levels, one spec per component folder, then the entrances coherence scaffold entrances ranks first, 10 to 20 of them and every one carrying outside trust in whose handler writes, a family that goes through one helper as one grouped entrance, and the rest left undeclared (the practice declare entrances); a trust level names every credential its callers present and the verifier each goes through (a legacy token beside a newer access token is two), read from the authentication classes the routes name, not from the default alone; the grammar is in docs/spec.md in the installed package
  step: give each real unit its own spec at whatever depth it sits, not one per top-level folder: run coherence mass, and for each folder it names as having no spec of its own, write its spec or declare it under ## folded in the spec of the component above, with why it belongs there (docs/spec.md, Folded folders); repeat until mass names none
    leaves: mass names no folder with no spec of its own
  step: check component boundaries and declare layers: run coherence boundaries to inspect component cycles, gravity wells, and split clusters; propose ## layers in the entry spec, layer: on each component, and exposes: on components whose internals should stay private, writing them once the user confirms; for legacy coupling that cannot be unwound during adoption, freeze it with coherence boundaries baseline --session <id> --agent <name> so only new boundary findings fail
    leaves: boundaries --check exits 0 (clean or baselined)
  step: declare the few invariants that matter most (security, tenant isolation, data integrity), each through the practice declare a requirement, proposing each to the user first in plain words: the invariant, what goes wrong for the project if it breaks, and how it would be checked; an invariant at a crossing whose trust level names several credentials is refuted once per credential; for a module boundary whose own code may use its internals, say which references the chokepoint governs (from: outside the component), and in a folder of a larger repository, where the boundary's callers live outside it, choose the references horizon in the config (a list of folders, or repository)
  step: run, then witness each refutation (the practice witness a refutation); a broken chokepoint is a finding to report with its bypass sites, not a failure to hide; a requirement the code already breaks stays a requirement, with a defect per site and an escalation, and a test that cannot run here is recorded as unable
    leaves: spec --check with 0 problems
  step: baseline what the project already held: coherence lexicon baseline, coherence boundaries baseline (when legacy component cycles remain), and coherence scaffold control --baseline for entrances with no traced control
    leaves: the baseline records in the journal
  step: tailor the count of restatements before it is the project's to lower: run coherence query mirrors --restatements, and classify each of the first twenty as real (one fact kept by hand), a data, seed, demo or example app's restatement on purpose (the reading already leaves out generated files, numbered migrations and example apps with a package.json of their own, and counts them as excluded as derived), a standalone script's copy, or different on purpose; propose to the user a restatements entry in coherence.config.json for each data file, demo or example folder and scripts folder, and for each copy different on purpose a `// differs on purpose from <home>: <how its behavior differs>` comment at the copy, each with its reason; write nothing until the user confirms, since each one lowers the count; then record each entry with decide, its reason as the because, and read query mirrors again to see the excluded and declared counts beside unheld (every key is in docs/config.md in the installed package); then tailor write-time advice the same way: read the Tuning line query mirrors prints (the config entries that would have silenced each message a session declined, with why), add any folder of made-up data the advice should leave quiet, a value pattern the project shares on purpose (model IDs, utility classes) and a class the project does not want, propose each as a restatements.advice entry with its reason, and write it only once the user confirms
    leaves: the confirmed restatements entries and comments, a decision for each, and the reading's counts after them
  step: find the methods the project already has (the practice harvest practices)
  step: ask the user how Coherence should run on pull requests, presenting both modes: fail (the check fails on a spec problem or a structural defect) or comment (one report comment on the pull request, updated on each push, and the check fails only when Coherence itself breaks); then run coherence ci install --host github --mode <their choice> --write, or record with decide that they declined; when ci install says invariants are checked by a test, tell the user the workflow does not run them, and add the run --form totality-oracle step it names where the project's tests can run in CI, or say in the pull request which job runs them
    leaves: .github/workflows/coherence.yml, or the decision's id
  step: commit coherence.config.json (and the registry's change, when adopt wrote one), the lexicon, the specs and practice files, the hook settings unless they were installed --local (when .gitignore keeps them out of git, add an exception for that one file, such as !.claude/settings.json, unless the user strongly prefers otherwise: the hooks are how Coherence reaches every session in the project, and a teammate's agent without them gets no vocabulary, specs, journal or checks), the CI workflow, .coherence/.gitignore (hooks install wrote it so git sees nothing Coherence regenerates), and .coherence/journal, .coherence/runs and .coherence/work
    leaves: the commit
  step: report what Scope's Home now says, in its own terms and with no verdict over the whole project: how many components the project has, how many invariants guard how many of them and how old the checks behind them are, any invariant whose last check failed, broken chokepoints, entrances with no traced control, how many detected entrances stay undeclared (a count, no finding), and components no enforcement covers; open Scope from the project's own folder if it is not open, and point the user at Home's replay of how the project took shape
  pitfall: both outside adopters' checks were red on arrival from Coherence's rejected names in their own prose, and npm link broke a pnpm build; install as a dev dependency and baseline what was already there (d-127ab8e4)
  pitfall: Scope failed when run from an adopter's own folder, because every page until then had been built from Coherence's checkout with --root (d-01976691)
  pitfall: a coverage report redirected into the adopter's root was read back as its source and grew on every run (df-79ac2d4e)
  pitfall: both outside adoptions left their route gaps open because nothing in the session's loop showed them (d-a1095ef2)
  pitfall: an adoption declared every detected entrance, 280 with trust assigned by rule, and its first reading led with 263 gaps no one had judged (d-a37af46f)
  pitfall: an adoption declared one spec per top-level folder and stopped, and a human had to ask for the nested units (df-9750aee2)
  pitfall: three trial adoptions of umami, whose .gitignore excludes .claude, each stopped at the commit to ask whether the hook settings should be committed (d-58daa53f)
  pitfall: an adoption recorded seven decisions for the 69 folders that belonged to the component above, and mass, which reads no decision, still named all 69 (d-8ebb2e2e)
  pitfall: a fresh adoption found its first requirements already false and its tests unable to run unattended, and had to improvise what to record (df-8ac95c4d)
  pitfall: in a monorepo, a session started at the repository root took the whole repository as the project: another team's specs reached orient, their practices fired, and .coherence was written at the root (df-0b68c987)
  pitfall: a chokepoint in a project nested below the repository top passed without searching the rest of the repository, where a product boundary's bypasses live; choose its references horizon (df-0d235229)
  pitfall: the user was asked which invariants to declare before anything had said what an invariant is, or what Coherence does with one (df-729d4e68)
  pitfall: Scope was opened only once adoption was over, so the user never saw the project's files gather into components while it happened (d-4b7f64e6)
  pitfall: an agent told to explain "before asking the user anything" asked nothing until it had written every spec, then explained and gave Scope's address in its last message (d-31c5c931)
  pitfall: a bullet inserted between another bullet and its refuted:, kinds: or checklist: lines took them, so that invariant fell back to a requirement while spec --check reported 0 problems; append a whole bullet after another's last line (df-f3826eaa)
  pitfall: a CI report said nothing to fix over three invariants that were all tests the workflow never ran (df-bc430807)
  pitfall: one trust level hid two credentials, a license JWT and a newer access token, and the route invariant was refuted against one verifier (df-58ad9322)
  pitfall: a .env fallback written with || exited /bin/sh before the fallback ran, so every test read not run (df-ee935642)
  learned: d-96eb6814, d-127ab8e4, d-a1095ef2, d-a37af46f, f658594, df-729d4e68, d-4b7f64e6, d-31c5c931, df-bc430807, df-58ad9322, df-ee935642
  reach: kernel
  because: the setup prompt was a method kept in prose, carried out once and reported in a chat reply that no later session reads; as a practice each step is delivered where its commands run, and the enactment is the durable record of how the project was adopted
- settle a domain term: A term enters the project's lexicon as the right kind of thing (a concept, an alias, a property, or ordinary code) with the reason recorded, before code or specs use it.
  when: command lexicon propose | command lexicon review
  step: read the term's live uses before naming it: coherence lexicon review <term>
  step: read what the sources the config names under lexiconSources say of the term: lexicon review prints its uses in their paths and names the sources outside the repository, which you may read, read-only, citing what you used; read no source the list does not name, and never production data
  step: for a term a model or table stores, read its schema and then the code that writes it before writing the definition: the nullable fields, signed amounts, blank or sentinel values, CHECK constraints, and every path that creates or changes its rows, the writes of the unusual case among them (a negative amount, a blank key); a constraint holds only where the database or the model's own validation enforces it on every write, never because one function checks it; the definition holds for the unusual rows as well as the typical one, and a fact about storage alone (how an absence is stored) goes in the spec of the component that owns the model, not the lexicon
  step: write no claim about the unusual rows that a write, a constraint or a named source does not confirm, nor a reason for them you did not find: leave it out, or keep the term provisional and escalate the question with what you found; in an unattended adoption, list each such question in the pull request for its reviewers
  step: decide what it is: the project's own concept, an alias of one, a property of one (a field, a column, a unit), or an ordinary programming word that needs no entry
  step: settle a contested term from the project's own history (commit messages, pull request discussion) and record the tie-break with decide
    leaves: the decision's id
  step: when the history does not settle it, escalate instead of deciding: two live senses that no record separates, the owner's word colliding with a name the lexicon rejected, or any rename, retire, reject or lift of a concept; carry on with the term provisional, and apply only with the human's words
    leaves: the escalation's id
  step: before rejecting a name, count the findings it would create; a word in ordinary use gets a qualifying rename, not a bare rejection
  step: propose, then apply with because and over; a human ruling carries the human's words with --human, and none is ever invented
  step: run coherence lexicon --check
    leaves: 0 rejected names and 0 unknown nouns beyond the baseline
  pitfall: rejecting a bare word turned 227 uses of a language keyword into findings (rt-cdcf2a29)
  pitfall: field and column names were nominated as unknown nouns until they were filed as properties of their concepts (d-3283157b)
  pitfall: identifiers written in backticks in specs were nominated as unknown nouns (d-9e7b9247)
  pitfall: common programming words kept as rejected names made hundreds of findings in ordinary code (d-f77ce193)
  pitfall: the owner's own word for a thing collided with a name the lexicon had rejected for another concept (c-c05b409e)
  pitfall: new nouns were left undeclared because the lexicon was outside the session's scope, where an escalation would have reached the owner (u-de8416b2)
  pitfall: definitions written for the typical row missed negative credits, customers with no subscription and their billing periods, a forecast preview read as every draft invoice, and a second ingestion path (df-afe54cd2)
  pitfall: a check in one helper (amount must be non-negative) was read as the column's constraint, so credit was defined as never negative while the code writes negative rows for expiry sweeps and clawbacks; and a blank organization was given a reason nothing confirmed (df-a11596be)
  learned: d-3283157b, d-f77ce193, d-2a689809, rt-cdcf2a29, df-afe54cd2, df-a11596be
  reach: kernel
  because: a lexicon entry is injected into every session, so a term filed as the wrong kind of thing (a field as a concept, a common word as a rejection) costs every later session a false finding or a missing one
- bound hook and plugin waits: Every hook deadline, per-contributor timeout, and circuit breaker shares one entrypoint deadline, tests production defaults, and never suppresses enforcing stop checks.
  when: edit src/lifecycle/**/*.ts adding setTimeout | edit src/lifecycle/**/*.ts adding deadlineAt | edit src/lifecycle/**/*.ts adding timeoutMs | edit src/lifecycle/**/*.ts adding benched
  step: compute one deadlineAt at the hook entrypoint and pass it through every phase rather than starting a fresh window per stage
    leaves: single deadlineAt threaded across resolution and execution
  step: keep warning deduplication keys free of varying millisecond counts or timestamps so repeat warnings collapse once per session
    leaves: deterministic dedupe key without duration strings
  step: separate warm tool-hook budgets from cold full-tree scan budgets, and never discard an already-computed synchronous result after the fact
    leaves: test covering both warm hook budget and cold scan budget
  step: include at least one test that invokes the production entrypoint with default timeout options (no test-only timeoutMs or deadlineMs overrides)
    leaves: test exercising production default timeout behavior
  step: never let a tool-hook optimization, catch block, or timeout benching suppress an enforcing check on Stop or SubagentStop
    leaves: test proving SubagentStop still runs and refuses when tool hooks are benched
  pitfall: separate phase deadlines and unisolated contributors let one slow check blow the hook budget or fail adjacent enforcing checks (1e048426, 969262a7, bc2e600b)
  learned: 1e048426, 969262a7, bc2e600b
  reach: internal
  because: timeout and benching logic tested only with short test overrides hides default-path hangs and silently weakens enforcing stops under failure
- check fix side effects: Before committing a bug fix, verify the neighboring invariants the fix touches so one fix does not open the next regression.
  when: revise
  step: check cold-start parity without pre-seeded caches or leak-guard eager parser startup when touching hooks, parsers, or boundary scans
    leaves: cold-process test pass with zero not-started parser misses
  step: check large-repository cost and timeout behavior whenever adding a synchronous scan or budget cap
    leaves: bounded scan verified without false timeouts on Coherence's own tree
  step: check sibling callers and other hook events (PreToolUse, PostToolUse, Stop, SubagentStop, CI) for monotonicity when changing error handling, caching, or skipping logic
    leaves: confirmation that no enforcing SubagentStop path was weakened
  pitfall: fixes for lazy parsers, nested diff lookups, and revise triggers each required follow-up rounds when cold-start or sibling-caller paths went untested (260d8d79, e3a450c3, 0252b4de)
  learned: 260d8d79, e3a450c3, 0252b4de
  reach: internal
  because: targeted bug fixes routinely narrow one path while breaking cold startup, large-repo latency, or enforcing stop checks on an adjacent path
