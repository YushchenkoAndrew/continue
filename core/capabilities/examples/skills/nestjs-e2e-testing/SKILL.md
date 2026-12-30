---
name: nestjs-e2e-testing
description: How to add or change an e2e test of a NestJS endpoint, with the fixtures the project has
version: 1.0.0
when_to_use: a test has to go through HTTP, guards, pipes and the database
when_not_to_use: a single service or function, where a unit test is enough
keywords: [nestjs, e2e, supertest, controller, endpoint, fixture, factory, jest]
tools: [find_tests, run_tests, read_symbol]
---

# Purpose

An e2e test that calls the endpoint over HTTP and checks what comes back.

# Needed before

The route, and what has to be true of the answer. If the request does not say what is right, read the controller and its response DTO; if they contradict the request, ask the user.

# Steps

1. Find the controller by its route, and the DTO it returns.
2. Find the e2e test that covers this controller, or the nearest one (`find_tests`). Do not start a new file if there is one.
3. Read how that file sets up: the module, the app, sign-in, and which seeds or factories it uses. See `references/fixtures.md`.
4. Add one test next to the ones for the same route. Take over its style. See `references/test-patterns.md`.
5. Optional: if the data the case needs cannot be made with the factories there are, extend a factory; do not write rows by hand.

# Verification

- Run only this file with `run_tests`.
- It has to pass, and to fail when the line that is checked is changed.
- If it fails in `beforeAll`, it is the set-up: see `references/troubleshooting.md`.

# Pitfalls

- Numbers and dates from the database can be strings in the answer.
- A test that depends on rows of another test works only in one order.
- The application is closed in `afterAll`, or Jest does not end.

# Not known

Which database the tests use is different in every project: look at the set-up, do not assume.
