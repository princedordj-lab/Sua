# Backend Agent Instructions

## Invariants / Guarantees

- Every source (file, image, audio, typed) now runs through the normalization layer (`normalizeDocument` in `prepareMaterial`) before any AI work.

