@pbi-483
Feature: set-local-secrets.ps1 saves AppHost parameters where Aspire CLI 17 keeps them
  `scripts/set-local-secrets.ps1` changes the parameters the local AppHost declares, in that checkout's Aspire user
  secrets. It asks `aspire secret path` where that file is, and to keep the tokens out of the working tree it refuses
  any answer that isn't an absolute path to a file named secrets.json.
  Aspire CLI 17.0.0 answers with a different path, of the form
  `<profile>\.aspire\secrets\aspire-<hash>\Development.json`. The script refuses it, so the owner can't change any
  AppHost parameter with it. The AppHost still reads its parameters from the .NET user secrets store, at
  `<appdata>\Microsoft\UserSecrets\aspire-<hash>\secrets.json`, the same `aspire-<hash>` folder name the CLI's answer
  carries.
  With this item, given CLI 17's answer, the script saves a changed parameter to that secrets.json and keeps every
  other key the file holds. Secret values still never go onto a command line, where other processes could read them.
  An answer that points inside the checkout is still refused, and nothing is written.
  In these scenarios "aspire" is a stand-in the test puts first on the script's PATH. It answers `aspire secret path`
  with the path the scenario gives it, and records the arguments of every call it gets. The owner's profile folder
  and app data folder are folders the test makes for the scenario, and the checkout is a stand-in whose AppHost
  declares the secret parameter "claude-oauth-token" and the plain parameter "dev-login". The scenarios run the
  script with PowerShell, and touch no real Aspire CLI, user secrets or checkout.

  Rule: Given CLI 17's secrets path, a changed parameter is saved to the AppHost's user secrets file, and the file's other keys stay as they were

    @ac-1
    Scenario: A changed secret parameter is saved to the user secrets file named by the hash in CLI 17's answer
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-old" and "Parameters:dev-login" as "octo-owner"
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then the script exits with code 0
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123"
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:dev-login" as "octo-owner"

    @ac-1
    Scenario: Keys the script doesn't ask about, nested ones included, stay as they were
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:dev-login" as "octo-owner", "ConnectionStrings:cache" as "localhost:6379", and a nested entry "AppHost" whose "OtlpApiKey" is "otlp-key-1"
      When the owner runs set-local-secrets.ps1, types "octo-new-owner" for dev-login and presses Enter for every other parameter
      Then the script exits with code 0
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:dev-login" as "octo-new-owner"
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "ConnectionStrings:cache" as "localhost:6379"
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds the nested entry "AppHost" whose "OtlpApiKey" is "otlp-key-1"
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds no key it didn't hold before

    @ac-1
    Scenario: The user secrets file doesn't exist yet, so the script creates it with the changed parameter
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      And there is no "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c" folder
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then the script exits with code 0
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123" and no other key

    @ac-1
    Scenario Outline: The folder the parameter is saved to follows the hash in CLI 17's answer
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-<hash>\Development.json", as CLI 17.0.0 does
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then the script exits with code 0
      And "<appdata>\Microsoft\UserSecrets\aspire-<hash>\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123"
      And no other folder under "<appdata>\Microsoft\UserSecrets" was created

      Examples:
        | hash             |
        | 3f9a1c           |
        | 0b7e44d2a9c51e68 |

    @ac-1
    Scenario: Nothing is written to the Development.json path CLI 17 names
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123"
      And there is no "<profile>\.aspire" folder

  Rule: No secret value goes onto the command line of any aspire call

    @ac-2
    Scenario: A changed secret parameter is saved without its value in any aspire call's arguments
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123"
      And the stand-in aspire was called at least once
      And "tok-new-123" appears in none of the arguments the stand-in aspire was called with

    @ac-2
    Scenario: Changing both a secret and a plain parameter puts neither value into any aspire call's arguments
      Given the stand-in aspire answers "aspire secret path" with "<profile>\.aspire\secrets\aspire-3f9a1c\Development.json", as CLI 17.0.0 does
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token, types "octo-new-owner" for dev-login and presses Enter for every other parameter
      Then "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:claude-oauth-token" as "tok-new-123"
      And "<appdata>\Microsoft\UserSecrets\aspire-3f9a1c\secrets.json" holds "Parameters:dev-login" as "octo-new-owner"
      And "tok-new-123" appears in none of the arguments the stand-in aspire was called with
      And "octo-new-owner" appears in none of the arguments the stand-in aspire was called with

  Rule: A secrets path inside the checkout is refused, and nothing is written

    @ac-3
    Scenario: A CLI 17 shaped path inside the checkout is refused
      Given the stand-in aspire answers "aspire secret path" with "<checkout>\.aspire\secrets\aspire-3f9a1c\Development.json"
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then the script exits with a code other than 0
      And the script's error says the secrets path "<checkout>\.aspire\secrets\aspire-3f9a1c\Development.json" is inside the checkout
      And no file in the checkout was created or changed
      And there is no "<appdata>\Microsoft\UserSecrets" folder
      And "tok-new-123" is in no file the test made for the scenario

    @ac-3
    Scenario: A secrets.json path inside the checkout is refused
      Given the stand-in aspire answers "aspire secret path" with "<checkout>\aspire-3f9a1c\secrets.json"
      When the owner runs set-local-secrets.ps1, types "tok-new-123" for claude-oauth-token and presses Enter for every other parameter
      Then the script exits with a code other than 0
      And the script's error says the secrets path "<checkout>\aspire-3f9a1c\secrets.json" is inside the checkout
      And no file in the checkout was created or changed
      And there is no "<appdata>\Microsoft\UserSecrets" folder
      And "tok-new-123" is in no file the test made for the scenario
