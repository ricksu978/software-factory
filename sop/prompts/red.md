# Red

The item's feature files are signed off and locked. Write the step definitions, and stubs for any code they call, with no behaviour, so that every scenario tagged with the item's tag fails on a `Then`. A scenario also tagged `@regression` is the one exception, described below.

- Don't edit the locked feature files. The factory undoes a change to one, restoring it to the lock commit, and fails the attempt.
- A scenario that passes now, or that fails on an undefined step, a `Given`, a `When` or a hook, fails this stage. It must fail on an assertion in a `Then`.
- A `@regression` scenario restates behaviour that already holds, so it must pass now. Its step definitions call the code that already exists, and no stub replaces behaviour it relies on.
- No test's result may depend on how busy the machine is. A test that passes on an idle machine must pass on a slow, busy CI runner too, so no step says something ends within a time, and no step definition or unit test compares a `Date.now()` or `performance.now()` difference with an upper limit, gives up waiting after less than 60 real seconds, or sleeps for a fixed time and then asserts that something has happened. In place of a time check, use a fake clock, or a count of the work in flight. A wait that must read the real clock gives up after 60 seconds or more, and a check that something took at least a given time is fine.
- Commit your work when you're done.
- If you couldn't read the results of a run you made, or you need an answer from the Product Owner before Red can go on, end your last message with a line that starts `QUESTION:` and says what you couldn't read or asks the one thing you need to know. The item then waits for the owner's answer, even when every scenario fails as it should. Leave the line out when you need nothing.
