# Harness Profiles

Language for curated harness profiles and their planned exposure in T3 Code. These terms do not imply that an integration is implemented, installed, authenticated, or qualified.

## Language

**Profile**:
A canonical, named hprof selection of skills and MCP servers for use with a native coding harness. A profile is harness-independent unless explicitly restricted.
_Avoid_: Harness installation, provider account

**Profile prompt**:
A profile's own system prompt (`profiles.<id>.prompt`), appended to each harness's default context at launch; never a replacement for it.
_Avoid_: System prompt override, persona file, developer instructions (the Codex channel that carries it)

**Variant**:
One of the two planned Pi routes for a profile in T3: ordinary Pi model selection or Pi using Claude Bridge. A variant is not a separate canonical profile.
_Avoid_: Duplicate profile, separate sign-in

**Logical provider key**:
The identity of one canonical profile/variant pair, independent of the identifier assigned to its T3 provider instance.
_Avoid_: T3 instance ID, display label

**T3 provider instance**:
A configured T3 entry representing one profile/variant pair through T3's Pi driver. Its existence is distinct from runtime readiness or successful authentication.
_Avoid_: hprof manifest registration, authenticated model
