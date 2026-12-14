# Refactor

The structure changes. The behaviour does not.

1. Pin the behaviour before you move anything: a characterization test, a snapshot, or a script that records current outputs. Type checks and lint are not a pin. If the area has no coverage, write the pin first. A pin asserts what callers can observe, so that it fails when the behaviour breaks and keeps passing when only the internals change.
2. Say what the code would look like if written today: the layout, the types, who calls what. Where the reshape crosses a module boundary or changes a type that many callers hold, sketch two shapes and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least.
3. Subtract first. Delete dead code, inline wrappers that have one caller, and drop redundant validation. Then reshape what is left.
4. Move in small steps and rerun the pin after each. When an internal API changes shape, migrate every caller and delete the old API in the same change, with no compatibility layer and no old and new paths side by side. A public API keeps its contract. After a rename, search strings, docs and comments too.
5. Prove the behaviour is unchanged by running the pin against the result. For a larger reshape, diff old and new outputs.
6. Check that it was worth it. A reader should now trace fewer layers, or hold less state in their head, to answer "where does X come from" and "what can change X". If neither improved, revert.

If you find a bug or a missing feature on the way, leave it out of this change and report it.

Reply with what changed in the structure, the pin, the proof that it still holds, and what you reverted.
