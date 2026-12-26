# KODE Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Strict Single-Tenant Isolation**: Every document under `/users/{userId}` and its subcollections (`private`, `brands`, `entries`, `reports`) must have `ownerId == request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. **PII Isolation**: User email, reporting manager, base location, and team contacts live exclusively under `/users/{userId}/private/{docId}` (`profile` and `team`) and are readable/writable only by the verified owner.
3. **No Orphaned Subcollection Records**: Subcollection `create` writes require `existsAfter(/databases/$(database)/documents/users/$(userId))`, ensuring the root workspace exists or is created in the same atomic batch.
4. **Immutable Ownership & Creation Time**: `ownerId`, `id`/`dateKey`, and `createdAt` can never change on update.
5. **Server Timestamp Integrity**: `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
6. **Bounded Payloads**: Every string enforces `.size()` limits matching `firebase-blueprint.json`, and every array enforces a strict `.size() <= MAX` cap (and element type checks on index 0 when non-empty).
7. **Zero Shadow Fields**: Create requires `hasAll` + `hasOnly`; update requires `affectedKeys().hasOnly(...)` inside named action branches wrapped by `isValid[Entity](incoming())`.
8. **No Blanket Reads**: `allow list` rules explicitly verify `isOwner(userId) && isVerifiedUser() && resource.data.ownerId == request.auth.uid`.

## 2. "Dirty Dozen" Adversarial Payloads
1. **Identity Spoofing on Workspace Create**: User A tries to write `/users/{userB}` with `ownerId: userB`. -> `PERMISSION_DENIED`
2. **Unverified Email Write**: Authenticated user with `email_verified: false` writes `/users/{uid}`. -> `PERMISSION_DENIED`
3. **Shadow Field Injection**: Create `/users/{uid}/brands/b1` with extra ghost field `isAdmin: true`. -> `PERMISSION_DENIED`
4. **PII Cross-User Read**: User A reads `/users/{userB}/private/profile`. -> `PERMISSION_DENIED`
5. **Unbounded String Poisoning**: Update `/users/{uid}/entries/2027-01-11` with `priority` of 5,000 chars. -> `PERMISSION_DENIED`
6. **Invalid Document ID Poisoning**: Create `/users/{uid}/brands/invalid$id@with#junk`. -> `PERMISSION_DENIED`
7. **Unbounded Array Injection**: Write `competitors` array with 100 entries (exceeds cap of 25). -> `PERMISSION_DENIED`
8. **Non-String Array Element Poisoning**: Write `competitors: [12345]` on a Brand doc. -> `PERMISSION_DENIED`
9. **Client-Spoofed Timestamp**: Create Brand doc with `createdAt: Timestamp(2020-01-01)` instead of `serverTimestamp()`. -> `PERMISSION_DENIED`
10. **Owner Mutation on Update**: Update Brand doc changing `ownerId` from `userA` to `userB`. -> `PERMISSION_DENIED`
11. **Value Poisoning on Whitelisted Key**: Update Brand doc `salesTargetCr: "ten crores"` (wrong type). -> `PERMISSION_DENIED`
12. **Orphaned Subcollection Write**: Write `/users/{uid}/reports/rep1` when `/users/{uid}` does not exist. -> `PERMISSION_DENIED`
