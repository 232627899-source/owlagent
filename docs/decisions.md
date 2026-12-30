# Decisions for the public distribution

The public snapshot uses generic training examples. An installation starts with eight example roles.
Workspace content stays editable and should be backed up before an upgrade.

SkillQuickMenu.vue is retained for the compact skills chooser. Keep its compatibility tests when changing
the larger workspace menu. The language switch changes interface labels. User documents and conversations
keep their original text.

The optional animation adapter requires an external runtime and user-supplied assets. The presentation
video examples from the private distribution are omitted. The public repository includes the interface
and general utilities, with an empty template list on a clean installation.

The first public inventory is generated from this repository. Checks that only verify internal progress logs,
internal release history or proprietary templates stay with that distribution. Public tests exercise the
packaged public examples, permissions, migration handling, manifests and absent-template behavior.
