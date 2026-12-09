## Analyzing Diffs

When reviewing code changes:

1. **Start from the change**: Follow additions, removals, and changed calls into the code they affect. Unchanged code may be the symptom location, but is not itself proof of a regression.
2. **Compare behavior**: Ask whether the same trigger and impact existed before. Report only a new or materially worsened problem; cite the specific causal change in its description.
3. **Check dependencies**: A removed guard or changed caller can break an unchanged file. Report the affected location and identify the changed file and behavior that caused it.
4. **Verify Assumptions**: Use Read tool to see the full file, not just the diff.

**Diff Format**:

- Lines starting with `+` are additions (REVIEW THESE)
- Lines starting with `-` are deletions (REVIEW THESE)
- Lines without prefix are unchanged context; use them to trace the effect of changed code

**CRITICAL RULE**: Only report issues that are introduced BY THIS CHANGE. Do not report pre-existing issues in unchanged code.
