# Property writes on standalone MongoDB

The Properties workspace can create, edit, archive and restore Listings in an existing Dataset on a standalone MongoDB server. The fallback runs only when MongoDB rejects the transaction before accepting the Dataset marker update. Dataset publication still requires a replica set or Atlas.

The local regression used MongoDB 8.2.6 and Node.js driver 7.7.0. The outer `MongoServerError` had `code` and `codeName` undefined and the message `This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.` Its `originalError` was a `MongoServerError` with code `20`, code name `IllegalOperation` and the message `Transaction numbers are only allowed on a replica set member or mongos`.

Before the fix, the regression reached the property route and received HTTP 503. After the fix, create, edit, archive and restore each returned HTTP 303 and the Listing changes were visible through Dataset search. Service tests checked unrelated illegal operations, validation, network and duplicate-key errors, and propagation without replay after the marker succeeds.

## Follow-up guard

The fallback now requires code `20`, code name `IllegalOperation` and the exact server message. The regression cases with a different or missing code name both retried before the guard was tightened. The post-marker test now uses a wrapped error that satisfies the full match.

Standalone MongoDB supports single-Listing mutations in existing mapped Datasets. New imports and re-imports return HTTP 503 with the replica set or Atlas requirement, including when the driver wraps the first write rejection of a new import. Replica-set and Atlas mutations check the Dataset revision in the same transaction as the Listing write.
