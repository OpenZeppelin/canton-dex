# Architecture map

Desktop structure maps built with the DEX OpenZeppelin components and React Flow.
Hover or focus a box or a choice row to read its documentation.

The Backend view separates the Fastify HTTP entry point from `main.ts` application
assembly. HTTP requests enter at the router; background workers call workflows without it.
Fastify dispatches to module handlers. IAM is its shared `onRequest` authentication hook.
Application wiring keeps fixed contexts for configured operators. New work uses each
pool's current owner; recovery retains the actor of an immutable stored command.
Activity reads persisted history through the domain stores; its read-only workflow
wrappers are explained in their tooltips, without arrows suggesting trade execution.
Request cancellation shares the durable request store and Canton adapters with settlement;
its worker returns rejected funds independently of automatic dispatch settings.

The DEX app shows the map under Dev -> Docs -> Architecture Atlas.
The normal frontend commands generate its content:

```sh
npm run dev --prefix frontend
npm run build --prefix frontend
```

Open `http://localhost:5180/#/dev/docs/architecture/system`.
`npm run architecture:content --prefix frontend` regenerates the content without Vite.

Edit [model.cjs](model.cjs) for entities, choices, layer membership and documentation.
Each entity describes its responsibility in `purpose`; `note` adds architectural
details when needed. Descriptions belong to this documentation model and do not
depend on application comments, source locations or commits.
Changes update automatically in `dev` and `dev:keycloak` and regenerate at build time.
[verify.cjs](verify.cjs) validates entities, choice ownership and layer membership before generation.
The viewer lives in `frontend/src/features/docs/architecture/`; its `graph-*.ts` files define each
view's boxes and connections.
Views: All Layers, Frontend, Client, Backend and Contracts. Canton has no view; All Layers shows its runtime as context.
Do not edit `model.generated.json` directly.
Business flows live only in [docs/flows](../flows/): each `.puml` is the source of its diagram
on the Daml flows page (Dev -> Docs -> Daml flows). The Atlas shows structure, not flows.

Tooltips explain responsibilities and ledger roles. They do not show source file
paths, line numbers or commit references.
Content checks do not establish runtime behavior.
