# Fixtures

Look for them in this order:

1. what the test file imports: factories, seeds, helpers for signing in
2. `test/`, `test/factories`, `test/fixtures`, `src/database/seeds`
3. `beforeAll` of a test for a similar route

Use a factory with the fields the case needs, and leave the others to its defaults.
