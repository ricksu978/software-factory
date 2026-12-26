# Green

Make the item's scenarios pass by writing the code they describe, one unit at a time: write a failing unit test, make it pass, then refactor.

- Don't edit the locked feature files. The factory undoes a change to one, restoring it to the lock commit, and fails the attempt.
- Every scenario in the suite must pass, the earlier items' included, and so must the repo's test and lint commands.
- The repo's Definition of Done follows. Meet every line you can.
- No test's result may depend on how busy the machine is. A test that passes on an idle machine must pass on a slow, busy CI runner too, so no step says something ends within a time, and no step definition or unit test compares a `Date.now()` or `performance.now()` difference with an upper limit, gives up waiting after less than 60 real seconds, or sleeps for a fixed time and then asserts that something has happened. In place of a time check, use a fake clock, or a count of the work in flight. A wait that must read the real clock gives up after 60 seconds or more, and a check that something took at least a given time is fine.
- Commit your work when you're done.
