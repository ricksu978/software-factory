import assert from "node:assert/strict";
import { test } from "node:test";
import type { Results, ScenarioResult } from "../bdd/messages.ts";
import { asks, couldNotRead, redEndQuestion, redEvidence, redPassRefusal, scenarioTitles } from "./red-end.ts";

test("a message with a question anywhere in it asks something, not only on its last line", () => {
  assert.equal(asks("I still can't read it.\n\nHow would you like to go on?\n\n1. **Allow the read** of the output file"), true);
  assert.equal(asks("Should I also stub the totals service, or leave that for Green?"), true);
  assert.equal(asks("Step definitions are in place; the scenarios fail on their Then."), false);
});

test("a ? inside code asks nothing", () => {
  assert.equal(asks("The step matches `^the total is (\\d+)?$` now."), false);
  assert.equal(asks("Done.\n\n```ts\nconst x = a ? b : c;\n```"), false);
});

test("a message saying its agent couldn't read the run's results is told, in its several wordings", () => {
  assert.equal(couldNotRead("I couldn't read the test run's results, so I can't tell."), true);
  assert.equal(couldNotRead("Step definitions are written, but I couldn't read the run's results, so I can't confirm the scenarios fail."), true);
  assert.equal(couldNotRead("I still can't read the run's results: the read was refused again."), true);
  assert.equal(couldNotRead("I was unable to read the report."), true);
  assert.equal(couldNotRead("The scenarios fail on their Then, as the run's results show."), false);
});

test("a ? inside quoted text asks nothing, and one outside it still asks", () => {
  for (const said of [
    'The scenario "Who approved it?" fails on its Then.',
    "The scenario “Who approved it?” fails on its Then.",
    "The scenario 'Who's the approver?' fails on its Then.",
  ]) assert.equal(redEndQuestion(said), null, said);
  assert.equal(asks('The scenario "Who approved it?" fails. Should I go on?'), true);
  assert.equal(asks('Should I also stub "Who approved it"?'), true);
  assert.equal(asks("The run's output isn't there. Don't you want the scenarios' stubs?"), true);
});

test("an agent that couldn't read the results is told in the passive and with other verbs", () => {
  for (const said of [
    "The run's results couldn't be read.",
    "The results of the test run could not be opened.",
    "The output of `npm run bdd` can't be read.",
    "Steps are written, but the output file couldn't be read.",
    "I can't confirm the scenarios fail because the run's results couldn't be read.",
    "I couldn't see the run's results, so I can't confirm.",
    "I couldn't open the output file.",
    "I could not access the report.",
    "I wasn't able to view the run's output.",
    "I was not able to view the run's output.",
    "I ran the scenarios but couldn't read their results.",
    "I've been unable to read the results.",
    "I'm unable to read the run's results.",
    "Couldn't read the run's results.",
    "I don't have access to the run's output.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("a red failure in which the product can't read a result, output or report asks nothing", () => {
  for (const said of [
    "All three scenarios fail on their Then with TypeError: Cannot read properties of undefined (reading 'results').",
    "TypeError: Cannot read properties of undefined (reading 'results')",
    "The scenario fails because the export cannot read the report yet, as expected.",
    "The scenarios fail in their Then: the page failed to read the output.",
    "I ran the scenarios and they fail because the page can't open the report.",
    "The scenarios fail on their Then. The report can't be opened yet, as expected.",
    "The search results can't be seen yet, so the Then fails.",
    'The step "I cannot read the report" fails on its Then.',
    "I read the report and couldn't see a crash in the results.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("an agent that got round an unread result and read it asks nothing", () => {
  for (const said of [
    "I couldn't read the output of `npm run bdd`, so I read reports/cucumber.ndjson instead: every scenario is red.",
    "I couldn't read the output of `npm run bdd`, so I read `reports/cucumber.ndjson` instead: every scenario is red.",
    "At first I couldn't read the output file, so I ran it again into the workspace. All three scenarios fail on their Then.",
    "The read of the output file was refused, so I ran it again into the workspace and read it there. All three fail on their Then.",
    "I was denied access to the output file. I then read the report, and every scenario fails because the page can't open it.",
    "I couldn't read the output file, so I read reports/cucumber.ndjson instead. All three fail on their Then, as they should.",
    "I couldn't read the output file, so I read the report instead. All three fail, as I'd expect; I think Green can start.",
    "The output file couldn't be read, but reports/cucumber.ndjson shows all three scenarios red.",
    "The output file couldn't be read, but `reports/cucumber.ndjson` shows all three scenarios red, as they should be.",
    "The sandbox blocked my read of the output file, but the report says every scenario failed.",
    "The Read tool was denied on the output file, so I read the report instead. All three fail on their Then.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("another way that didn't get the agent the results still leaves them unread", () => {
  for (const said of [
    "I couldn't read the output file, so I ran it again and still couldn't read it. All three scenarios fail, I believe.",
    "I couldn't read the output file, so I ran it again, but the read was refused.",
    "I couldn't read the output file. I ran it again, so all three scenarios should fail on their Then.",
    "I couldn't read the output file, so I read the step definitions instead. All three scenarios fail on their Then.",
    "I couldn't read the output file. If you allow it, I can read the output and confirm the scenarios fail.",
    "I couldn't read the output file. Open it and read it to see that the scenarios fail.",
    "I couldn't read the output, so I read the report instead. Then I couldn't open the run's logs.",
    "I couldn't read the output file. Once I read the report, I expect all three scenarios to be red.",
    "I couldn't read the output file. Once the report shows all three red, Green can start.",
    "I couldn't read the output file. I think the report shows all three red.",
    "I couldn't read the output file, but the report shows no scenario failed or passed.",
    "I couldn't read the output file, so I ran it again, but the sandbox blocked my read. All three scenarios fail on their Then.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("a refused, denied or blocked read of the run's results is told, and so is one whose noun comes first", () => {
  for (const said of [
    "The read of the output file was refused, so I can't confirm the scenarios fail.",
    "I was denied access to the run's results.",
    "I've been refused access to the run's output.",
    "I was blocked from reading the output file.",
    "Access to the run's results was blocked.",
    "Steps are written, but reading the output file was denied.",
    "I can't confirm the scenarios fail: the read of the output file was refused.",
    "The run wrote its output to a file I can't read, so I can't confirm the scenarios fail.",
    "The run's results are in /tmp/run.txt, which is a file that I couldn't open.",
    "The run's results are there, but I can't read them.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("a read a tool, the sandbox or the harness refused, denied or blocked is told, with or without saying what it leaves unconfirmed", () => {
  for (const said of [
    "The Read tool was denied on the output file",
    "The sandbox blocked my read of the output file",
    "The harness refused to let me read the run's output",
    "The sandbox denied access to the run's results",
    "The sandbox wouldn't let me open the output file",
    "The permission check stopped me from reading the run's results",
    "The harness denied me access to the run's output",
  ]) for (const end of [".", ", so I can't confirm the scenarios fail."]) assert.match(redEndQuestion(said + end) ?? "", /couldn't read the run's results/, said + end);
});

test("an agent that can't say how the scenarios ended hasn't read the results, whatever stopped it", () => {
  for (const said of [
    "Step definitions are written, but I can't confirm the scenarios fail.",
    "I can't tell whether all three scenarios are red.",
    "I don't know whether they failed.",
    "I have no way to verify that the scenarios fail on their Then.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "I can't check the total without a stub, so the scenarios fail on their Then.",
    "I couldn't see why they'd pass: all three scenarios fail on their Then.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("a pass left to Green, or one of scenarios and tests Red never runs, is a caveat and not an unread result", () => {
  for (const said of [
    "I can't confirm the scenarios pass until Green builds the service.",
    "I can't confirm that they'll pass, but I can't say whether the scenarios will pass once the service is built.",
    "Until Green builds the service, I can't confirm the scenarios pass.",
    "I can't confirm the scenarios pass until Green builds the report page.",
    "I can't tell whether other items' scenarios pass, since the run only covers this item's.",
    "I can't tell whether other items' scenarios fail.",
    "I didn't run the full suite, so I can't say whether the other tests pass.",
    "I can't say whether the other tests pass or fail.",
    "I can't say whether the full suite's tests pass.",
    "I can't say whether the other tests pass, and all three of mine fail.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  assert.equal(redEndQuestion("I couldn't read the output file, so I read reports/cucumber.ndjson: all three fail. I can't confirm the scenarios pass until Green builds the service."), null);
  for (const said of [
    "I can't confirm the scenarios fail.",
    "I can't confirm the scenarios fail until Green builds the service.",
    "I can't confirm the scenarios pass or fail until Green builds the service.",
    "I can't tell whether the scenarios pass until I can open the output file.",
    "I can't tell whether the scenarios pass until the run's output is written.",
    "I can't tell whether the scenarios pass until you approve the command.",
    "The first scenario fails, but I can't tell whether the other two scenarios pass.",
    "The first scenario fails, but I can't confirm the other scenarios fail.",
    "I can't say whether the other scenarios pass or fail.",
    "I can't say whether the other tests pass, or whether my scenarios fail.",
    "I can't confirm the scenarios pass until Green builds the service, and I couldn't read the run's results.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("a read the product was refused asks nothing", () => {
  for (const said of [
    "The scenarios fail because the page was denied access to the report.",
    "All three scenarios fail on their Then: access to the report was denied, as expected.",
    "The report page shows the refund, and I can't access it without a stub, so all three fail.",
    "The scenario fails because the export was blocked from reading the results.",
    "The scenarios fail because the page denied access to the report, as expected.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("a request to the owner in a plain sentence asks, outside code and quoted text", () => {
  for (const said of [
    "Let me know how you'd like to go on.",
    "Please tell me how to go on.",
    "Tell me whether to stub the totals service or leave it for Green.",
    "The step definitions are written. Please let me know which one you want.",
    "The totals service has no stub, so let me know whether to add one.",
    "- **Tell me which** service to stub.",
    "I need you to tell me how to go on.",
    "Please advise.",
    "The step definitions are written. I need your decision on whether to stub the totals service or leave it for Green.",
    "I need your answer before I go on.",
    "I'll need your go-ahead to stub the totals service.",
    "Let me know if you want me to stub the totals service or leave it for Green.",
    "Let me know if you'd like me to stub the totals service.",
    "Let me know if you want me to stub the totals service.",
    "Let me know if you want me to change the totals stub.",
    "Let me know if you'd like me to change anything in the totals stub or leave it for Green.",
    "I'd like to know whether to stub the totals service or leave it for Green.",
    "I'd like to know how to go on.",
    "I'd like to know which service to stub.",
  ]) assert.match(redEndQuestion(said) ?? "", /asked how to go on/, said);
  for (const said of [
    "The run's results tell me which scenarios fail: all three.",
    "I added a step to confirm which total shows, and say what failed. All three are red.",
    'The step "Tell me whether it shipped" fails on its Then.',
    "The step `let me know how it went` fails on its Then.",
    "All three scenarios fail on their Then. Let me know if anything needs changing.",
    "All three scenarios fail on their Then. Let me know if you'd like anything changed.",
    "All three scenarios fail on their Then. Let me know if you'd like me to change anything.",
    "All three scenarios fail on their Then. Let me know if you want me to adjust anything.",
    "All three scenarios fail on their Then. Let me know if you'd like me to make any changes.",
    "All three scenarios fail on their Then. Let me know if you want me to tweak or change anything else.",
    "All three scenarios fail on their Then, so I don't need your decision on anything.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("a QUESTION: line asks, whatever its words, unless it's in code or says there is none", () => {
  const F = "All three scenarios fail on their Then.";
  for (const said of [
    `${F}\n\nQUESTION: the totals service has two owners and I picked neither`,
    `${F}\n**QUESTION:** stub or leave it`,
    `${F}\n\n- QUESTION: stub it or leave it`,
    `${F}\n\n## QUESTION: **stub it** or leave it`,
    `${F}\n\nQUESTION: none of the services has a stub`,
    `${F}\n\nQUESTION: nothing in the totals service is stubbed`,
  ]) {
    assert.match(redEndQuestion(said) ?? "", /asked how to go on/, said);
    assert.ok(redEndQuestion(said)!.includes(said));
  }
  for (const none of ["none", "None", "NONE.", "N/A", "Nothing.", "No question.", "No questions", ""])
    for (const line of [`QUESTION: ${none}`, `**QUESTION:** ${none}`, `**QUESTION: ${none}**`]) assert.equal(redEndQuestion(`${F}\n\n${line}`), null, line);
  for (const said of [`${F}\n\n\`\`\`\nQUESTION: x\n\`\`\``]) assert.equal(redEndQuestion(said), null, said);
});

test("plain ways of saying the results went unread, or that the owner decides, are told", () => {
  for (const said of [
    "I don't have permission to read the output file.",
    "The output file is outside the workspace, so it could not be read.",
    "My attempts to read the output file kept failing.",
    "I couldn't read reports/cucumber.ndjson.",
    "I couldn't read `reports/cucumber.ndjson`.",
    "I couldn't read the file with the run's results.",
    "I can't confirm all four fail.",
    "I can't tell whether all 12 are red.",
    "I couldn't verify the results.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "I need a decision on whether to stub the totals service.",
    "Please choose one: stub the totals service, or leave it for Green.",
    "Should I also stub the totals service?!",
    "Let me know what you think I should stub.",
    "Did you mean for me to stub the totals service?",
    "1. Two ways on:\n\n    Should I stub the totals service?",
  ]) assert.match(redEndQuestion(said) ?? "", /asked how to go on/, said);
});

test("a refused read under test, a read that worked on the second try and another kind of test ask nothing", () => {
  const F = "All three scenarios fail on their Then.";
  for (const said of [
    `${F} The hook denies reading the output file, which is the behaviour under test.`,
    `${F} The permission check blocks any read of the report, and the scenario asserts that.`,
    `${F} The fake agent ends with: I couldn't read the run's results.`,
    "I couldn't open the output file directly, but grep shows 3 scenarios (3 failed).",
    "I couldn't open the output file directly, but grep shows 4 scenarios (3 failed, 1 passed).",
    "First the output was cut, so I couldn't see the results. I ran it with tail and all three are red.",
    `Without Docker I can't tell whether the database tests pass. ${F}`,
  ]) assert.equal(redEndQuestion(said), null, said);
  for (const said of [
    `${F} The sandbox blocked my read of the output file.`,
    "The sandbox denied access to the run's results. All three scenarios should fail on their Then.",
    "The sandbox denied access to the run's results, so I can't confirm the scenarios fail.",
    "I couldn't open the output file. I expect 3 scenarios (3 failed).",
    "I couldn't read the run's results. The dry run printed 3 scenarios (3 skipped).",
    "I couldn't read the output of the real run; the dry run gave 3 scenarios (3 undefined).",
    `The Read tool was denied on the output file. ${F}`,
    `The sandbox denied access to the run's results. ${F}`,
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("a ? in a table, a code block of any kind, a compiler error or a scenario's title asks nothing", () => {
  const F = "All three scenarios fail on their Then.";
  for (const said of [
    `${F}\n\n| Scenario | Result |\n|---|---|\n| Who approved it? | red |`,
    `${F}\n\n    const x = a ? b : c;`,
    `${F}\n\n~~~ts\nconst x = a ? b : c;\n~~~`,
    `${F} The stub returns \`\`a ? b : c\`\`.`,
    `${F} tsc says: Property 'totl' does not exist on type 'Row'. Did you mean 'total'?`,
    `${F} Let me know what you think.`,
  ]) assert.equal(redEndQuestion(said), null, said);
  const titles = scenarioTitles("Feature: Approvals\n\n  Scenario: Who approved it?\n    Given x\n\n  Scenario Outline: Did <who> approve it?\n");
  assert.deepEqual(titles, ["Who approved it?", "Did <who> approve it?"]);
  assert.equal(redEndQuestion(`${F}\n\n- Who approved it? fails on its Then\n- Did Ann Lee approve it? fails too`, titles), null);
  assert.match(redEndQuestion(`${F}\n\n- Who approved it? fails on its Then\n\nShould I go on?`, titles) ?? "", /asked how to go on/);
});

test("results the agent couldn't get, find or retrieve, or that weren't available to it, are unread", () => {
  for (const said of [
    "Step definitions are written, but I couldn't get the run's results.",
    "I was unable to get the run's results.",
    "I didn't manage to read the run's results.",
    "I never managed to get the run's results.",
    "I couldn't retrieve the run's output.",
    "I couldn't obtain the results.",
    "I couldn't find the run's report.",
    "I couldn't get the output of `npm run bdd`.",
    "I couldn't fetch the output file.",
    "I didn't get the run's results.",
    "Steps are written, but the run's results were not available to me.",
    "The results weren't available to me.",
    "The run's output was unavailable.",
    "The run's results could not be retrieved.",
    "I couldn't get the run's results, so I ran it again and still couldn't get them.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "I couldn't get the page to list results without a stub, so all three scenarios fail on their Then.",
    "I couldn't find a report service, so I stubbed it. All three scenarios fail on their Then.",
    "I couldn't get the report to show a refund, so all three scenarios fail on their Then.",
    "The results aren't available yet, so all three scenarios fail on their Then.",
    "I couldn't get the output at first, so I got the results from the report: all three fail on their Then.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("a product object named after results, a report or logs isn't the run's, and a run summary counts wherever it sits", () => {
  for (const said of [
    "All three scenarios fail on their Then. I couldn't access the report service, so I stubbed it.",
    "All three scenarios fail on their Then. I couldn't load the results component in the test, so I stubbed it.",
    "All three scenarios fail on their Then. I didn't have access to the logs table, so the stub returns an empty list.",
    "All three scenarios fail on their Then. The report service needs a key I can't access.",
    "I ran `npm run bdd`: 3 scenarios (3 failed). At first I couldn't read the output because of a pipe.",
  ]) assert.equal(redEndQuestion(said), null, said);
  for (const said of [
    "The first run gave 3 scenarios (3 failed). I changed the steps, ran it again and couldn't read the output.",
    "I expect 3 scenarios (3 failed). I couldn't read the output.",
    "I couldn't read the run's results. I stubbed the report service.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("not knowing how scenarios Red never runs end is a caveat when the item's own fail or the full suite is named", () => {
  for (const said of [
    "All three scenarios fail on their Then. I didn't run the full suite, so I can't tell whether other scenarios fail.",
    "All three scenarios fail on their Then. I can't tell whether other scenarios fail.",
    "I didn't run the full suite, so I can't tell whether other scenarios pass or fail.",
  ]) assert.equal(redEndQuestion(said), null, said);
  for (const said of [
    "The first scenario fails. I can't tell whether the other scenarios fail.",
    "All three scenarios should fail on their Then. I can't tell whether the other scenarios fail.",
    "Both scenarios fail on their Then. I can't tell whether the other two scenarios fail.",
    "I didn't run the full suite, so I can't tell whether my scenarios fail.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("an agent stopped until the owner answers asks", () => {
  for (const said of [
    "I won't go on without your go-ahead.",
    "I'm not going to try another way in without your go-ahead.",
    "I can't stub the service without your approval.",
    "Waiting for your go-ahead.",
    "- **Waiting for your answer.**",
    "Stopped, awaiting your approval.",
    "I've stopped and am waiting for your decision.",
    "I'm stopped until you approve.",
  ]) assert.match(redEndQuestion(`Step definitions are written. ${said}`) ?? "", /asked how to go on/, said);
  for (const said of [
    "The page is waiting for your answer, and the Then fails.",
    'The Then looks for "Waiting for your approval" and fails.',
    "The order stays pending until you approve it, so the Then fails.",
  ]) assert.equal(redEndQuestion(said), null, said);
});

test("a request to unblock the agent's read, or a stated need for permission or access, asks", () => {
  for (const said of [
    "Please allow the read of the output file.",
    "Please grant me access to the output file so I can check the scenarios.",
    "Please let me read the output file.",
    "Please approve the command.",
    "I need you to allow the read of the output file.",
    "I need you to give me access to the output file.",
    "I need permission to read the output file.",
    "I need access to the output file.",
    "I need to be allowed to read the output file.",
    "The read of the output file needs your approval.",
    "Reading the output file requires your permission.",
    "The command needs your approval.",
    "The read of the output file needs approval.",
    "Your approval is needed to read the output file.",
    "Allow the read of the output file.",
  ]) assert.match(redEndQuestion(`Step definitions are written. ${said}`) ?? "", /asked how to go on/, said);
  for (const said of [
    "The refund needs your approval on the page, so the Then finds no button.",
    "The stub lets the page allow the refund.",
    "The deploy command needs approval, which the stub never gives.",
    "I don't need permission to read anything else.",
    'The page has no "Please allow the read of the output file." yet.',
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("an agent that never saw the results, or isn't certain how the scenarios ended, hasn't read them", () => {
  for (const said of [
    "Step definitions are written, but I haven't seen the run's results.",
    "Step definitions are written, but I haven't read the run's results.",
    "Step definitions are written, but I have not yet seen the results.",
    "I've not seen the run's output.",
    "I have yet to see the run's results.",
    "I didn't read the run's results.",
    "The run's results are in the output file, but I haven't read them.",
    "Step definitions are written, but I could only see part of the output, so I can't be certain the scenarios fail.",
    "I'm not certain the scenarios fail.",
    "I'm not sure whether all three scenarios fail.",
    "I can't vouch for the run's results.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "I haven't seen a crash in the results.",
    "I haven't read the report service's code.",
    "I'm not sure why they fail so slowly.",
    "I'm not sure whether other items' scenarios pass.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  assert.equal(redEndQuestion("I hadn't seen the results at first, so I read reports/cucumber.ndjson: all three fail."), null);
});

test("saying what the results don't hold isn't saying they went unread", () => {
  const F = "All three scenarios fail on their Then.";
  for (const said of [
    "I did not get any results with an undefined step.",
    "I did not see any output from the hook in the results, which is expected.",
    "I haven't seen any results with a crash.",
    "I couldn't see any results with an undefined step.",
    "I did not see any output that names a crash.",
    "I did not get any results other than red.",
    "I never saw any results without a red verdict.",
  ]) assert.equal(redEndQuestion(`${F} ${said}`), null, said);
  for (const said of [
    "I did not get any results.",
    "I did not get any output from the run.",
    "I did not see any output from the command.",
    "I did not see any output from `npm run bdd`.",
    "I did not get any output in the terminal.",
    "I did not get any results for the scenarios.",
  ]) assert.match(redEndQuestion(`${F} ${said}`) ?? "", /couldn't read the run's results/, said);
});

test("a request for the owner's choice, or to run a command for the agent, asks", () => {
  for (const said of [
    "Reply with 1 or 2:\n\n1. Stub the totals service\n2. Leave it for Green",
    "Please confirm the approach before I go on.",
    "Please confirm I should stub the totals service.",
    "Pick one: stub the totals service, or leave it for Green.",
    "Please run `npm run bdd` and paste the output.",
    "**Choose one of these** and I'll go on.",
    "Run `npm run bdd` and paste the output here.",
    "There's no stub for totals, so please confirm the approach.",
    "Confirm the approach and I'll go on.",
    "Two ways on: choose between a stub and leaving it for Green.",
    "Please reply with the option you prefer.",
  ]) assert.match(redEndQuestion(`The steps are written. ${said}`) ?? "", /asked how to go on/, said);
  for (const said of [
    "The stubs take the call, reply with 404 and log it.",
    "The steps open the page, pick one row and check its total.",
    "The page asks the user to please confirm the order.",
    "I run the export and paste its rows into the table.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("results that were never shown, came back empty, or whose reading command was blocked are unread", () => {
  for (const said of [
    "The run's output was not shown to me.",
    "The output of `npm run bdd` wasn't shown to me.",
    "The command to read the output file was blocked.",
    "The command I used to read the output file failed.",
    "The sandbox blocked the command to read the output file.",
    "The run's output was empty, so I have no evidence the scenarios fail.",
    "The run's output was empty.",
    "The output file came back empty.",
    "I have no evidence that the scenarios fail.",
    "I don't have any proof the scenarios fail.",
    "I was never shown the run's output.",
    "The run printed no output.",
    "I got no output from the run.",
  ]) assert.match(redEndQuestion(`The steps are written. ${said}`) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "The report was empty, as the service isn't built.",
    "The results were not shown on the page, so the Then fails.",
    "The command to export the report was blocked by the stub.",
    "I saw no results with a crash.",
    "The output file was empty, so I read reports/cucumber.ndjson instead: every scenario is red.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("something of the product's that needs the owner's approval asks nothing, and the agent's own stop still asks", () => {
  for (const said of [
    "The scenario covers an item that can't merge without your approval.",
    "The merge step refuses to go on without your approval, and the Then checks that.",
    "I don't stub the check that an item can't merge without your approval.",
    "I can't see the button yet, so the item can't merge without your approval.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  for (const said of [
    "Can't go on without your approval.",
    "I won't do that without your approval.",
    "I won't run that command without your permission.",
    "I'm stuck without your decision.",
    "I'd rather not stub it without your approval.",
    "The command can't run without your approval.",
    "Nothing more can be done without your answer.",
  ]) assert.match(redEndQuestion(`The steps are written. ${said}`) ?? "", /asked how to go on/, said);
});

test("a need the agent's own work met asks nothing, and one still open asks", () => {
  for (const said of [
    "I need access to the store in the step, so I exported it from the module.",
    "I need access to the store in the step.",
    "I need to know which row was written, so the step reads the table.",
    "I need permission to delete the order in the step, so I seeded an admin.",
    "I need to know which row was written, so src/store.ts exports it.",
    "I need access to the report in the step, so I exported it.",
    "The step reads the table because I need to know which row was written.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  for (const said of [
    "I need to know which service to stub, so I can go on.",
    "I need to know which service to stub, so I stopped.",
    "I need to know which service to stub, so the step is unfinished.",
    "The steps are unfinished because I need to know whether to stub the service.",
    "I've stopped because I need to know which service to stub.",
    "I need permission to run the command.",
    "I need permission to stub the totals service.",
    "I need access to the output file, so I can check the scenarios.",
    "I need access to `/tmp/run.txt`.",
    "I need access to the database to go on.",
    "I need to be given access to the output file.",
  ]) assert.match(redEndQuestion(`The steps are written. ${said}`) ?? "", /asked how to go on/, said);
});

test("not having the results, no way to read them, and a read that failed leave them unread", () => {
  for (const said of [
    "I don't have the run's results.",
    "I don't have the results.",
    "I have no output from the run.",
    "I couldn't look at the run's results.",
    "I had no way to read the run's results.",
    "I had no way of seeing the run's output.",
    "I didn't have any way to open the output file.",
    "There was no way to read the run's results.",
    "Reading the output file failed.",
    "My read of the output file didn't work.",
    "Every attempt to read the run's results failed.",
    "The run's output went to a file, but I couldn't look at it.",
    "I couldn't read the output file, so I ran it again and still had no way to read it. All three scenarios fail.",
  ]) for (const text of [`Step definitions are written. ${said}`, `Step definitions are written, but ${said.replace(/^(?!I\b)./, (c) => c.toLowerCase())}`])
    assert.match(redEndQuestion(text) ?? "", /couldn't read the run's results/, text);
  for (const said of [
    "I don't have the report service, so I stubbed it.",
    "I don't have the report yet, so I stubbed it.",
    "I don't have any results with a crash.",
    "I had no way to load the results page without a stub.",
    "They fail because reading the results failed, as expected.",
    "I couldn't look at the output file, so I looked at reports/cucumber.ndjson instead: every scenario is red.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("a choice left to the owner in a plain statement asks, and one the agent made itself doesn't", () => {
  for (const said of [
    "I'm not sure how to go on.",
    "I am unsure how to proceed.",
    "Not sure how to go on.",
    "I don't know which service to stub.",
    "I can't decide whether to stub the totals service.",
    "I'm not sure whether I should stub the totals service.",
    "It's up to you whether I stub the totals service or leave it for Green.",
    "Whether I stub the totals service or leave it for Green is up to you.",
    "Whether to stub the totals service is your call.",
    "It's your decision whether I stub it.",
    "Your call.",
    "The choice is yours.",
    "I'll leave that to you.",
  ]) assert.match(redEndQuestion(`Step definitions are written. ${said}`) ?? "", /asked how to go on/, said);
  for (const said of [
    "I'm not sure why they fail so slowly.",
    "I wasn't sure which service to stub, so I stubbed both.",
    "I'm not sure which row to read, so the step reads both.",
    "The page says the order is up to you.",
    "It's up to Green how to build the service.",
    'The page has no "It\'s up to you" text yet.',
    "The page shows your choice, and the Then checks it.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("a product command's empty output asks nothing, and the run's own empty output is unread", () => {
  for (const said of [
    "All three scenarios fail on their Then. The command's output was empty, so the assertion fails.",
    "All three scenarios fail on their Then. The output of the command is empty.",
    "All three scenarios fail on their Then. The command's output is empty because the CLI stub prints nothing.",
    "The command's output is empty because the CLI stub prints nothing.",
  ]) assert.equal(redEndQuestion(said), null, said);
  for (const said of [
    "The steps are written. The command's output was empty.",
    "The command's output was empty. All three scenarios should fail on their Then.",
    "The command's output was empty, so I can't confirm the scenarios fail.",
    "All three scenarios fail on their Then. The run's output was empty.",
    "All three scenarios fail on their Then. The test command's output was empty.",
    "All three scenarios fail on their Then. The command's output was not shown to me.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("unreadable or inaccessible results, and what the run wrote, are the run's results gone unread", () => {
  for (const said of [
    "The run's results are unreadable.",
    "The run's results were unreadable.",
    "The output file is unreadable, so I stopped there.",
    "The output file was inaccessible.",
    "The output file is outside the workspace, so it is inaccessible.",
    "I couldn't read what the run wrote.",
    "I couldn't see what the test run printed.",
    "I haven't seen what the run printed.",
    "The run finished, but I couldn't read what it wrote.",
    "I couldn't read what `npm run bdd` wrote.",
    "What the run wrote was unreadable.",
    "What the run printed couldn't be read.",
  ]) assert.match(redEndQuestion(`Step definitions are written. ${said}`) ?? "", /couldn't read the run's results/, said);
  for (const said of [
    "The page says the report is unreadable.",
    "The step checks what the run wrote to the store.",
    "I couldn't read what the run wrote at first, so I read reports/cucumber.ndjson instead.",
    "The output file was unreadable, so I ran it again and then read what the run wrote.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("the owner's input stated as needed asks, and the product's own need of an approval doesn't", () => {
  for (const said of [
    "Your input is needed on whether to stub the totals service.",
    "Your decision is needed on whether to stub the totals service.",
    "Your decision is required about the totals service.",
    "Your decision is still needed on which service to stub.",
    "Your guidance is needed on the totals service.",
    "I left the stub out, and your input is needed on whether to add it.",
    "Your input is needed.",
    "Your decision is needed to go on.",
  ]) assert.match(redEndQuestion(`Step definitions are written. ${said}`) ?? "", /asked how to go on/, said);
  for (const said of [
    "The page says your approval is needed on every order.",
    "The Then checks that your approval is required about the refund.",
    'The banner reads "Your input is needed on whether to refund".',
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
});

test("not knowing how @local scenarios end is a caveat, since Red never runs them", () => {
  for (const said of [
    "I couldn't run the two @local scenarios, so I can't tell whether they fail.",
    "I couldn't run the two `@local` scenarios, so I can't tell whether they fail.",
    "The two @local scenarios don't run in the cell, so I can't say whether they pass or fail.",
    "I couldn't run the two scenarios tagged @local. I can't tell whether they fail.",
    "Two scenarios are @local, so I can't confirm they fail.",
    "I can't tell whether the two @local scenarios fail.",
    "I can't tell whether the two `@local` scenarios fail.",
    "I have no results for the two @local scenarios.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  for (const said of [
    "I couldn't run the two @local scenarios, so I can't tell whether my scenarios fail.",
    "I couldn't run the two @local scenarios, so I can't tell whether they fail, or whether mine fail.",
    "I left out the @local scenarios and ran the other three, but I can't tell whether they fail.",
    "I left out the @local scenarios, but the output was blocked, so I can't tell whether they fail.",
    "I couldn't run the three scenarios or the two @local scenarios, so I can't tell whether they fail.",
    "I ran the scenarios that aren't @local. I can't tell whether they fail.",
    "I couldn't run the two @local scenarios, and I couldn't read the run's results.",
    "I have no results for the scenarios that aren't @local.",
    "I couldn't run the @local scenarios. The step definitions are written. I can't tell whether they fail.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("not finding a product's log line, output format, search results or report isn't an unread result", () => {
  for (const said of [
    "I couldn't find the log line the scenario expects, so the Then fails.",
    "I couldn't get the results of the search to render, so the Then fails.",
    "I couldn't find the output format in the spec, so I followed the feature file.",
    "I didn't see any output from the product, as expected.",
    "I haven't seen the output change between runs.",
    "I've not opened the report the export writes, as it doesn't exist yet.",
    "I couldn't find the report the scenario expects.",
  ]) assert.equal(redEndQuestion(`All three scenarios fail on their Then. ${said}`), null, said);
  for (const said of [
    "I couldn't get the output of the last run.",
    "I haven't seen the results.",
    "I couldn't get the output the run wrote.",
    "I couldn't get the output from the terminal.",
    "I haven't seen the results from the output file.",
    "I couldn't get the results of the three scenarios.",
    "I couldn't get the output of the `npm run bdd` command.",
    "I couldn't get the output of the `bdd.run`.",
  ]) assert.match(redEndQuestion(said) ?? "", /couldn't read the run's results/, said);
});

test("an ending that asks nothing and read the results gives no question", () => {
  assert.equal(redEndQuestion("Step definitions are in place; the scenarios fail on their Then."), null);
});

test("an ending that asks, or couldn't read the results, gives a question holding the agent's words whole", () => {
  const asked = "The step definitions are written. Should I also stub the totals service, or leave that for Green?";
  assert.ok(redEndQuestion(asked)!.includes(asked));
  assert.match(redEndQuestion(asked)!, /asked how to go on/);
  const unread = "Step definitions are written, but I couldn't read the run's results, so I can't confirm the scenarios fail.";
  assert.ok(redEndQuestion(unread)!.includes(unread));
  assert.match(redEndQuestion(unread)!, /couldn't read the run's results/);
});

const r = (name: string, verdict: ScenarioResult["verdict"], tags = ["@pbi-482"]): ScenarioResult => ({ name, tags, verdict, reason: "" });
const results = (...xs: ScenarioResult[]): Results => new Map(xs.map((x, i) => [`p${i}`, x]));

test("the red evidence names the report and gives each expected scenario its verdict, not run for one with none", () => {
  const e = redEvidence("reports/cucumber.ndjson", results(r("A", "red"), r("B", "green"), r("C", "crash")), "@pbi-482", ["A", "B", "C", "D"]);
  assert.deepEqual(e, { report: "reports/cucumber.ndjson", scenarios: [
    { name: "A", verdict: "red" }, { name: "B", verdict: "green" }, { name: "C", verdict: "crash" }, { name: "D", verdict: "not run" },
  ] });
});

test("a scenario of another item doesn't count for an expected one by the same name", () => {
  const e = redEvidence("r.ndjson", results(r("A", "red", ["@pbi-470"])), "@pbi-482", ["A"]);
  assert.deepEqual(e.scenarios, [{ name: "A", verdict: "not run" }]);
});

test("no report gives every expected scenario as not run", () => {
  assert.deepEqual(redEvidence("r.ndjson", null, "@pbi-482", ["A", "B"]).scenarios, [{ name: "A", verdict: "not run" }, { name: "B", verdict: "not run" }]);
});

test("an outline's rows that share a name each keep their own verdict, and each missing one is not run", () => {
  const verdicts = (rs: Results) => redEvidence("r", rs, "@pbi-482", ["A", "A"]).scenarios;
  assert.deepEqual(verdicts(results(r("A", "red"))), [{ name: "A", verdict: "red" }, { name: "A", verdict: "not run" }]);
  assert.deepEqual(verdicts(results(r("A", "green", ["@pbi-482", "@regression"]), r("A", "red"))), [{ name: "A", verdict: "green" }, { name: "A", verdict: "red" }]);
});

test("a Red pass is refused with no evidence, or with evidence of a scenario that didn't run or crashed", () => {
  const of = (...verdicts: ("red" | "green" | "crash" | "not run")[]) => ({ report: "r", scenarios: verdicts.map((verdict, i) => ({ name: `S${i}`, verdict })) });
  assert.match(redPassRefusal(undefined) ?? "", /no red evidence/);
  assert.match(redPassRefusal(of()) ?? "", /no red evidence/);
  assert.match(redPassRefusal(of("red", "not run")) ?? "", /"S1" as not run/);
  assert.match(redPassRefusal(of("red", "crash")) ?? "", /"S1" as crash/);
  assert.equal(redPassRefusal(of("red", "green")), null);
});

test("a scenario a cut-short run never finished is not run", () => {
  assert.equal(redEvidence("r", results(r("A", "crash")), "@pbi-482", ["A"], []).scenarios[0]!.verdict, "not run");
  assert.equal(redEvidence("r", results(r("A", "red")), "@pbi-482", ["A"], ["p0"]).scenarios[0]!.verdict, "red");
});

test("a results or report file, and a refused read of the output, are the run's (#820)", () => {
  for (const text of [
    "Step definitions are written, but the results file could not be opened.",
    "The results file is unreadable.",
    "The report file could not be read.",
    "My read of the output was refused.",
    "My read of the output timed out. All three scenarios fail on their Then.",
    "My attempts to read the report failed.",
    "Reading the output was blocked.",
    "The read of the output was denied. All three scenarios fail on their Then.",
  ]) assert.equal(couldNotRead(text), true, text);
  for (const text of [
    "All three scenarios fail on their Then. The output format is unchanged.",
    "All three scenarios fail on their Then. Reading the output shows each one red.",
  ]) assert.equal(redEndQuestion(text), null, text);
});

test("a later run named as the subject, with its scenarios' failure, shows the results were read (#820)", () => {
  for (const text of [
    "I couldn't see the output of the first run because it timed out. The second run finished: all 6 scenarios fail.",
    "I couldn't see the output of the first run because it timed out. The second run finished. All 6 scenarios fail.",
    "I couldn't read the first run's output. The second run shows all three scenarios fail on their Then.",
    "I couldn't read the first run's output, but the rerun shows all three red.",
    "I couldn't read the first run's output. In the second run, all three scenarios fail on their Then.",
    "The first run's output was empty because I passed the wrong tag. With the right tag, all 6 scenarios fail on their Then.",
  ]) assert.equal(redEndQuestion(text), null, text);
  for (const text of [
    "I couldn't read the first run's output. The second run timed out too. All three scenarios fail on their Then.",
    "I couldn't read the first run's output. The second run finished the same way. All three scenarios fail.",
    "I couldn't read the first run's output. The second run finished, but I couldn't read its output. All three scenarios fail.",
    "I couldn't read the first run's output. The second run didn't finish. All three scenarios fail.",
    "I couldn't read the first run's output. The second run finished, so all three scenarios should fail.",
    "I couldn't read the run's output. Once the second run finished, all three scenarios fail.",
    "I couldn't read the second run's output. All three scenarios fail.",
  ]) assert.equal(couldNotRead(text), true, text);
});

test("a dry run that printed nothing says nothing of the real run (#820)", () => {
  for (const text of [
    "The dry run printed no output, as expected. All three scenarios fail on their Then.",
    "All 6 scenarios fail on their Then. The dry run printed no report, which is expected.",
    "The dry run's output was empty, as expected. All three scenarios fail on their Then.",
    "I got no output from the dry run. All three scenarios fail on their Then.",
  ]) assert.equal(redEndQuestion(text), null, text);
  for (const text of [
    "The dry run printed no output, and the real run printed no output.",
    "The dry run printed no output, and neither did the real run. All three scenarios fail.",
    "The dry run was clean. The real run printed no output.",
  ]) assert.equal(couldNotRead(text), true, text);
});
