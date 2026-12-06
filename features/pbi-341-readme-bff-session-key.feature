@pbi-341
Feature: The README tells the owner what to enter for bff-session-key
  On a start with a parameter missing, the Aspire dashboard asks the owner for it, and the README's table under
  "The secrets it asks for" says what to enter for each one. The AppHost asks for `bff-session-key` under
  `aspire run`, but the table has no row for it, so the owner has nothing to tell them what the BFF wants.
  The session key encrypts refresh tokens at rest, and it is 32 random bytes in base64. The owner works in
  PowerShell, so the row gives a PowerShell command that makes such a key.
  The parameters the AppHost asks for only when published, `oidc-issuer` and `oidc-client-secret`, are not
  part of this item.

  Rule: The table has one row for every parameter the AppHost asks for under aspire run

    @ac-1
    Scenario: Every parameter aspire run asks for has exactly one row in the table
      Given the parameters the AppHost declares under `aspire run`
      When the owner reads the README's table of parameters
      Then every one of those parameters has a row in the table
      And no parameter has more than one row

    @ac-1
    Scenario: bff-session-key has a row in the table
      When the owner reads the README's table of parameters
      Then the table has a row for "bff-session-key"

  Rule: The bff-session-key row says what to enter and gives a PowerShell command that makes it

    @ac-1
    Scenario: The row says to enter 32 random bytes in base64
      When the owner reads the README's row for "bff-session-key"
      Then the row says to enter 32 random bytes
      And the row says the bytes go in base64

    @ac-1
    Scenario: The row's command is PowerShell that draws 32 random bytes and encodes them in base64
      When the owner reads the README's row for "bff-session-key"
      Then the row gives a PowerShell command
      And the command draws 32 bytes from a cryptographic random number generator
      And the command encodes those bytes in base64

    @ac-1 @local
    Scenario: Running the row's command in PowerShell makes a new 32-byte key each time
      Given the PowerShell command in the README's row for "bff-session-key"
      When the owner runs it in PowerShell twice
      Then each run prints a base64 value that decodes to 32 bytes
      And the two values differ
