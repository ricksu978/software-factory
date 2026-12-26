@pbi-638
Feature: Green and address are given the approved spec wording to copy, and self-review is told which of it the branch lacks
  An item can change the factory's rules. Its body then has a `## Changes the factory's rules` section, with one
  heading per place it changes, such as `### Spec §6` or `### .factory/dor.md`, and under each a Before quote and
  an After quote. The owner approves that After text before the item is built. Today Green's and the PR
  addresser's briefs don't carry the After text, so the agent writes its own words for the rule, and self-review
  doesn't check that the branch holds the approved words.
  With this item, Green's brief (the build stage's) and the PR addresser's brief (the address stage's) each hold
  every After text exactly as the item gives it, under its heading's label, and every such brief tells the agent
  to use owner-approved text word for word, not reworded, and to report it when the text can't be used as
  written. The self-reviewer's and the PR addresser's briefs name each After text that the design spec, or the
  policy file its heading names, doesn't hold on the branch, quote it, ask for a finding on it, and say the
  branch keeps `main`'s newer words where `main` changed the same sentence after the approval. The spec and the
  policy files are read as prose, so markup, escaped characters and line breaks inside them don't count as a
  difference. Self-review still passes or fails on the reviewer's own answer.
  The scenarios run the cell engine against a fake control plane, a fake agent, a fake repo host and a fake
  clock, and read the briefs the fake agent was given. The run's branch, its design spec and its policy files
  are built in a scratch repo for each scenario.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And CI passes on every commit unless a scenario says otherwise

  Rule: Green's and the PR addresser's briefs hold each approved After text exactly, under its heading's label

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                                 | after                                                                                      |
        | Spec §6  | A lease lasts ten minutes.             | A lease lasts *five* minutes — renewed every `60 s`, and 'Queued' again once it lapses.     |

    @ac-1
    Scenario: The PR addresser's brief holds the After text for Spec §6 exactly, under the label "Spec §6"
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief holds, under the label "Spec §6", the text "A lease lasts *five* minutes — renewed every `60 s`, and 'Queued' again once it lapses." character for character

    @ac-1
    Scenario: The PR addresser's brief doesn't hold the Before text as the wording to copy
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief holds, under the label "Spec §6", the text "A lease lasts *five* minutes — renewed every `60 s`, and 'Queued' again once it lapses." character for character
      And the PR addresser's brief doesn't hold, under the label "Spec §6", the text "A lease lasts ten minutes."

    @ac-2
    Scenario: Green's brief holds the After text for Spec §6 exactly, under the label "Spec §6"
      When the cell runs from green
      Then Green's brief holds, under the label "Spec §6", the text "A lease lasts *five* minutes — renewed every `60 s`, and 'Queued' again once it lapses." character for character

    @ac-2
    Scenario: The Green that follows a CI failure is also given the After text for Spec §6
      Given Green pushed "c0ffee1" and ended its claim while CI on it was still running
      And CI has since reported the check "ci" failed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7201"
      When the next claim's cell runs from green
      Then Green's brief holds, under the label "Spec §6", the text "A lease lasts *five* minutes — renewed every `60 s`, and 'Queued' again once it lapses." character for character

  Rule: Each heading's After text appears under its own label

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading           | before                     | after                                                  |
        | Spec §6           | A lease lasts ten minutes. | A lease lasts five minutes.                            |
        | .factory/dor.md   | The item fits one Sprint.  | The item fits one Sprint and has a Size of 8 or less.  |

    @ac-3
    Scenario: The PR addresser's brief holds both After texts, each under its own heading's label
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief holds, under the label "Spec §6", the text "A lease lasts five minutes." character for character
      And the PR addresser's brief holds, under the label ".factory/dor.md", the text "The item fits one Sprint and has a Size of 8 or less." character for character
      And the PR addresser's brief doesn't hold, under the label "Spec §6", the text "The item fits one Sprint and has a Size of 8 or less."
      And the PR addresser's brief doesn't hold, under the label ".factory/dor.md", the text "A lease lasts five minutes."

  Rule: Every Green and PR addresser brief says owner-approved text is used word for word, and is reported when it can't be

    @ac-4
    Scenario: Green's brief for an item that changes the rules says to use owner-approved text word for word and report it if it can't be used
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading | before                     | after                       |
        | Spec §6 | A lease lasts ten minutes. | A lease lasts five minutes. |
      When the cell runs from green
      Then Green's brief says owner-approved text must be used word for word, not reworded
      And Green's brief says to report it when owner-approved text can't be used as written

    @ac-4
    Scenario: The PR addresser's brief for an item that changes the rules says to use owner-approved text word for word and report it if it can't be used
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading | before                     | after                       |
        | Spec §6 | A lease lasts ten minutes. | A lease lasts five minutes. |
      And the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief says owner-approved text must be used word for word, not reworded
      And the PR addresser's brief says to report it when owner-approved text can't be used as written

  Rule: An item that changes no rules gets the word-for-word instruction and no approved-text block

    Background:
      Given item 482's body has no "## Changes the factory's rules" section

    @ac-4 @ac-5
    Scenario: Green's brief for an item with no rules section holds the instruction and no approved text
      When the cell runs from green
      Then Green's brief says owner-approved text must be used word for word, not reworded
      And Green's brief says to report it when owner-approved text can't be used as written
      And Green's brief holds no approved-text block

    @ac-4 @ac-5
    Scenario: The PR addresser's brief for an item with no rules section holds the instruction and no approved text
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief says owner-approved text must be used word for word, not reworded
      And the PR addresser's brief says to report it when owner-approved text can't be used as written
      And the PR addresser's brief holds no approved-text block

    @ac-5
    Scenario: A body with a rules-like section under another heading still gets no approved-text block
      Given item 482's body has a "## Rule changes" section with a "### Spec §6" heading and the After quote "A lease lasts five minutes."
      When the cell runs from green
      Then Green's brief says owner-approved text must be used word for word, not reworded
      And Green's brief holds no approved-text block

  Rule: The self-reviewer's brief names each approved After text the branch's design spec lacks, quotes it and asks for a finding

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                                     | after                                                         |
        | Spec §10 | A failed stage retries once.               | A failed stage retries twice, then asks the owner.            |

    @ac-6
    Scenario: A branch whose spec lacks the After text for Spec §10 gets a self-review brief that names it and asks for a finding
      Given the design spec on the run's branch has section §10 reading "A failed stage retries once."
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text
      And the self-reviewer's brief holds the text "A failed stage retries twice, then asks the owner."
      And the self-reviewer's brief asks for a finding on the missing approved text for "Spec §10"

    @ac-6
    Scenario: A branch whose spec has the After text in another section still lacks it in §10
      Given the design spec on the run's branch has section §10 reading "A failed stage retries once."
      And the design spec on the run's branch has section §11 reading "A failed stage retries twice, then asks the owner."
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text

    @ac-6 @regression
    Scenario: A branch whose spec holds the After text in §10 gets a self-review brief that names no missing text
      Given the design spec on the run's branch has section §10 reading "Stages. A failed stage retries twice, then asks the owner. Then it waits."
      When the cell runs self-review
      Then the self-reviewer's brief names no missing approved text

    @ac-6
    Scenario: A branch whose spec has a near miss of the After text still lacks it
      Given the design spec on the run's branch has section §10 reading "A failed stage retries twice, then asks the Owner."
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text

  Rule: An After text under a policy file's heading is looked for in that file on the branch

    @ac-6
    Scenario: A branch whose .factory/dor.md lacks its After text gets a self-review brief that names it and asks for a finding
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading         | before                    | after                                                 |
        | .factory/dor.md | The item fits one Sprint. | The item fits one Sprint and has a Size of 8 or less. |
      And the file ".factory/dor.md" on the run's branch reads "The item fits one Sprint."
      When the cell runs self-review
      Then the self-reviewer's brief names ".factory/dor.md" as missing approved text
      And the self-reviewer's brief holds the text "The item fits one Sprint and has a Size of 8 or less."
      And the self-reviewer's brief asks for a finding on the missing approved text for ".factory/dor.md"

    @ac-7
    Scenario: The self-reviewer's brief names the spec's missing After text and not the one .factory/dor.md holds
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading         | before                       | after                                                 |
        | Spec §10        | A failed stage retries once. | A failed stage retries twice, then asks the owner.    |
        | .factory/dor.md | The item fits one Sprint.    | The item fits one Sprint and has a Size of 8 or less. |
      And the design spec on the run's branch has section §10 reading "A failed stage retries once."
      And the file ".factory/dor.md" on the run's branch reads "Ready. The item fits one Sprint and has a Size of 8 or less. Then it can be claimed."
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text
      And the self-reviewer's brief doesn't name ".factory/dor.md" as missing approved text

  Rule: Only the After texts the branch lacks are named

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                                 |
        | Spec §6  | A lease lasts ten minutes.   | A lease lasts five minutes.                           |
        | Spec §10 | A failed stage retries once. | A failed stage retries twice, then asks the owner.    |
      And the design spec on the run's branch has section §6 reading "Leases. A lease lasts five minutes."
      And the design spec on the run's branch has section §10 reading "A failed stage retries once."

    @ac-7
    Scenario: The self-reviewer's brief names only the After text the branch lacks
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text
      And the self-reviewer's brief doesn't name "Spec §6" as missing approved text

    @ac-7
    Scenario: The PR addresser's brief names only the After text the branch lacks
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief names "Spec §10" as missing approved text
      And the PR addresser's brief doesn't name "Spec §6" as missing approved text

  Rule: The spec is read as prose, so markup, escaped characters and line breaks inside the After text don't make it missing

    @ac-8
    Scenario: A spec that holds the After text with markup inside it and broken over several lines doesn't have it named as missing
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                                            |
        | Spec §6  | A lease lasts ten minutes.   | A lease lasts five minutes.                                      |
        | Spec §10 | A failed stage retries once. | A failed stage retries twice, then asks the owner in NeedsInput. |
      And the design spec on the run's branch has section §6 reading "A lease lasts ten minutes."
      And the design spec on the run's branch has section §10 written as this HTML:
        """
        <p>A failed stage <b>retries twice</b>,
          then asks the owner
          in <code>NeedsInput</code>.</p>
        """
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §6" as missing approved text
      And the self-reviewer's brief doesn't name "Spec §10" as missing approved text

    @ac-8
    Scenario: A spec that holds the After text with its ampersand and ">" escaped doesn't have it named as missing
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                                         |
        | Spec §6  | A lease lasts ten minutes.   | A lease lasts five minutes.                                   |
        | Spec §10 | A failed stage retries once. | Retries > 2 & no answer send the item to NeedsInput.          |
      And the design spec on the run's branch has section §6 reading "A lease lasts ten minutes."
      And the design spec on the run's branch has section §10 written as this HTML:
        """
        <p>Retries &gt; 2 &amp; no answer send the item to NeedsInput.</p>
        """
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §6" as missing approved text
      And the self-reviewer's brief doesn't name "Spec §10" as missing approved text

    @ac-8
    Scenario: A spec whose markup hides a different word still lacks the After text
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                                            |
        | Spec §10 | A failed stage retries once. | A failed stage retries twice, then asks the owner in NeedsInput. |
      And the design spec on the run's branch has section §10 written as this HTML:
        """
        <p>A failed stage <b>retries once</b>,
          then asks the owner
          in <code>NeedsInput</code>.</p>
        """
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text

  Rule: A brief that names missing approved text says the branch keeps main's newer words where main changed the same sentence after the approval

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                              |
        | Spec §10 | A failed stage retries once. | A failed stage retries twice, then asks the owner. |
      And the design spec on the run's branch has section §10 reading "A failed stage retries once."

    @ac-9
    Scenario: The self-reviewer's brief says main's newer words are kept where main changed the same sentence after the approval
      When the cell runs self-review
      Then the self-reviewer's brief names "Spec §10" as missing approved text
      And the self-reviewer's brief says the branch keeps main's newer words where main changed the same sentence after the approval

    @ac-9
    Scenario: The PR addresser's brief says main's newer words are kept where main changed the same sentence after the approval
      Given the run resumes at address with PR 57 open
      And a trusted review comment waits on PR 57
      When the cell runs
      Then the PR addresser's brief names "Spec §10" as missing approved text
      And the PR addresser's brief says the branch keeps main's newer words where main changed the same sentence after the approval

  Rule: Self-review passes or fails on the reviewer's own answer, whatever approved text the branch lacks

    Background:
      Given item 482's body has a "## Changes the factory's rules" section with these entries:
        | heading  | before                       | after                                              |
        | Spec §10 | A failed stage retries once. | A failed stage retries twice, then asks the owner. |
      And the design spec on the run's branch has section §10 reading "A failed stage retries once."

    @ac-10 @regression
    Scenario: A reviewer that answers APPROVED passes self-review though the branch lacks the After text
      Given the self-reviewer answers "APPROVED" on its first round
      When the cell runs self-review
      Then self-review passed

    @ac-10 @regression
    Scenario: A reviewer that keeps reporting findings fails self-review as it does today
      Given the self-reviewer reports a finding on every round
      When the cell runs self-review
      Then self-review failed
