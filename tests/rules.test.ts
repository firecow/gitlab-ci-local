import {evaluateRuleIf, getRulesResult} from "../src/rules.js";
import {GitData} from "../src/git-data.js";
import {WriteStreamsMock} from "../src/write-streams.js";
import {Argv} from "../src/argv.js";
import fs from "fs-extra";
import os from "node:os";

let writeStreams;
let gitData: GitData;
let argv: Argv;

beforeAll(async () => {
    writeStreams = new WriteStreamsMock();
    gitData = await GitData.init("tests", writeStreams);
    argv = await Argv.build({}, writeStreams);
});


test.concurrent("GITLAB_CI on_success", () => {
    const rules = [
        {if: "$GITLAB_CI == 'false'"},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
});

test.concurrent("Regex on undef var", () => {
    const rules = [
        {if: "$CI_COMMIT_TAG =~ /^v\\d+.\\d+.\\d+/"},
    ];
    const variables = {};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "never", allowFailure: false, variables: undefined});
});

test.concurrent("Negated regex on undef var", () => {
    const rules = [
        {if: "$CI_COMMIT_TAG !~ /^v\\d+.\\d+.\\d+/"},
    ];
    const variables = {};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
});

test.concurrent("GITLAB_CI fail and fallback", () => {
    const rules = [
        {if: "$GITLAB_CI == 'true'"},
        {when: "manual"},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});
});

test.concurrent("Undefined if", () => {
    const rules = [
        {when: "on_success"},
    ];
    const variables = {};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
});

test.concurrent("Undefined when", () => {
    const rules = [
        {if: "$GITLAB_CI", allow_failure: false},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
});

test.concurrent("Early return", () => {
    const rules = [
        {if: "$GITLAB_CI", when: "never"},
        {when: "on_success"},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "never", allowFailure: false, variables: undefined});
});

test.concurrent("VAR exists positive", () => {
    const ruleIf = "$VAR";
    const val = evaluateRuleIf(ruleIf, {VAR: "set-value"});
    expect(val).toBe(true);
});

test.concurrent("rejects ${VAR} curly-bracket reference", () => {
    expect(() => evaluateRuleIf("${VAR} == 'true'", {VAR: "true"}))
        .toThrow(/rules:rule if invalid expression syntax/);
});

test.concurrent("VAR exists fail", () => {
    const ruleIf = "$VAR";
    const val = evaluateRuleIf(ruleIf, {});
    expect(val).toBe(false);
});

test.concurrent("VAR exists empty", () => {
    const ruleIf = "$VAR";
    const val = evaluateRuleIf(ruleIf, {VAR: ""});
    expect(val).toBe(false);
});

test.concurrent("VAR not null success", () => {
    const ruleIf = "$VAR != null";
    const val = evaluateRuleIf(ruleIf, {VAR: ""});
    expect(val).toBe(true);
});

test.concurrent("VAR not null fail", () => {
    const ruleIf = "$VAR != null";
    const val = evaluateRuleIf(ruleIf, {});
    expect(val).toBe(false);
});

test.concurrent("VAR equals true success", () => {
    const ruleIf = "$VAR == 'true'";
    const val = evaluateRuleIf(ruleIf, {VAR: "true"});
    expect(val).toBe(true);
});

test.concurrent("VAR equals true fail", () => {
    const ruleIf = "$VAR == 'true'";
    const val = evaluateRuleIf(ruleIf, {VAR: "false"});
    expect(val).toBe(false);
});

test.concurrent("VAR regex match success", () => {
    const ruleIf = "$VAR =~ /testvalue/";
    const val = evaluateRuleIf(ruleIf, {VAR: "testvalue"});
    expect(val).toBe(true);
});

test.concurrent("VAR regex match success - case insensitive", () => {
    const ruleIf = "$VAR =~ /testvalue/i";
    const val = evaluateRuleIf(ruleIf, {VAR: "testvalue"});
    expect(val).toBe(true);
});

test.concurrent("VAR regex match fail", () => {
    const ruleIf = "$VAR =~ /testvalue/";
    const val = evaluateRuleIf(ruleIf, {VAR: "spiffy"});
    expect(val).toBe(false);
});

test.concurrent("VAR regex match fail - case insensitive", () => {
    const ruleIf = "$VAR =~ /testvalue/i";
    const val = evaluateRuleIf(ruleIf, {VAR: "spiffy"});
    expect(val).toBe(false);
});

test.concurrent("VAR regex not match success", () => {
    const ruleIf = "$VAR !~ /testvalue/";
    const val = evaluateRuleIf(ruleIf, {VAR: "notamatch"});
    expect(val).toBe(true);
});

test.concurrent("VAR regex not match success - case insensitive", () => {
    const ruleIf = "$VAR !~ /testvalue/i";
    const val = evaluateRuleIf(ruleIf, {VAR: "notamatch"});
    expect(val).toBe(true);
});

test.concurrent("VAR regex not match fail", () => {
    const ruleIf = "$VAR !~ /testvalue/";
    const val = evaluateRuleIf(ruleIf, {VAR: "testvalue"});
    expect(val).toBe(false);
});

test.concurrent("VAR regex not match fail - case insensitive", () => {
    const ruleIf = "$VAR !~ /testvalue/i";
    const val = evaluateRuleIf(ruleIf, {VAR: "testvalue"});
    expect(val).toBe(false);
});

test.concurrent("VAR undefined", () => {
    const ruleIf = "$VAR =~ /123/";
    const val = evaluateRuleIf(ruleIf, {});
    expect(val).toBe(false);
});

test.concurrent("VAR undefined (2nd condition)", () => {
    const ruleIf = "true && $VAR =~ /123/";
    const val = evaluateRuleIf(ruleIf, {});
    expect(val).toBe(false);
});

test.concurrent("Conjunction success", () => {
    const ruleIf = "$VAR1 && $VAR2";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: "val"});
    expect(val).toBe(true);
});

test.concurrent("Conjunction fail", () => {
    const ruleIf = "$VAR1 && $VAR2";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: ""});
    expect(val).toBe(false);
});

test.concurrent("Disjunction success", () => {
    const ruleIf = "$VAR1 || $VAR2";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: ""});
    expect(val).toBe(true);
});

test.concurrent("Disjunction fail", () => {
    const ruleIf = "$VAR1 || $VAR2";
    const val = evaluateRuleIf(ruleIf, {VAR1: "", VAR2: ""});
    expect(val).toBe(false);
});

test.concurrent("Complex parentheses junctions var exists success", () => {
    const ruleIf = "$VAR1 && ($VAR2 || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: "val", VAR3: ""});
    expect(val).toBe(true);
});

test.concurrent("Complex parentheses junctions var exists fail", () => {
    const ruleIf = "$VAR1 && ($VAR2 || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: "", VAR3: ""});
    expect(val).toBe(false);
});

test.concurrent("Complex parentheses junctions regex success", () => {
    const ruleIf = "$VAR1 =~ /val/ && ($VAR2 =~ /val/ || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: "val", VAR3: ""});
    expect(val).toBe(true);
});

test.concurrent("Complex parentheses junctions regex success - case insensitive", () => {
    const ruleIf = "$VAR1 =~ /val/i && ($VAR2 =~ /val/ || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "VAL", VAR2: "val", VAR3: ""});
    expect(val).toBe(true);
});

test.concurrent("Complex parentheses junctions regex fail", () => {
    const ruleIf = "$VAR1 =~ /val/ && ($VAR2 =~ /val/ || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "val", VAR2: "not", VAR3: ""});
    expect(val).toBe(false);
});

test.concurrent("Complex parentheses junctions regex fail - case insensitive", () => {
    const ruleIf = "$VAR1 =~ /val/i && ($VAR2 =~ /val/ || $VAR3)";
    const val = evaluateRuleIf(ruleIf, {VAR1: "VAL", VAR2: "not", VAR3: ""});
    expect(val).toBe(false);
});

test.concurrent("Regex with escape characters from variable", () => {
    const ruleIf = "$TAG =~ $TAG_REGEX";
    const val = evaluateRuleIf(ruleIf, {TAG: "prefix/1.0.0", TAG_REGEX: "/^prefix\\/.+/"});
    expect(val).toBe(true);
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/350", () => {
    let rules, rulesResult, variables;
    rules = [
        {if: "$CI_COMMIT_BRANCH =~ /master$/", when: "manual"},
    ];
    variables = {CI_COMMIT_BRANCH: "master"};
    rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});

    rules = [
        {if: "$CI_COMMIT_BRANCH =~ /$BRANCHNAME/", when: "manual"},
    ];
    variables = {CI_COMMIT_BRANCH: "master", BRANCHNAME: "master"};
    rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "never", allowFailure: false, variables: undefined});
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/300", () => {
    let rules, rulesResult, variables;
    rules = [
        {if: "$VAR1 && (($VAR2 =~ /ci-skip-job-/ && $VAR2 =~ $VAR3) || ($VAR2 =~ /ci-skip-stage-/ && $VAR2 =~ $VAR3))", when: "manual"},
    ];
    variables = {VAR1: "val", VAR2: "ci-skip-job-", VAR3: "/ci-skip-job-/"};
    rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});

    rules = [
        {if: "$VAR1 && (($VAR2 =~ /ci-skip-job-/ && $VAR2 =~ $VAR3) || ($VAR2 =~ /ci-skip-stage-/ && $VAR2 =~ $VAR3))", when: "manual"},
    ];
    variables = {VAR1: "val", VAR2: "ci-skip-stage-", VAR3: "/ci-skip-stage-/"};
    rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/424", () => {
    const rules = [
        {if: "$CI_COMMIT_REF_NAME =~ /^(develop$|release\\/.*|master$)/", when: "manual"},
    ];
    const variables = {CI_COMMIT_REF_NAME: "develop"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/609", () => {
    const rules = [
        {if: "$CI_COMMIT_REF_NAME =~ $PROD_REF", when: "manual"},
    ];
    const variables = {CI_COMMIT_REF_NAME: "main", PROD_REF: "/^(master|main)$/"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});
});

test.concurrent("optional manual job", () => {
    const jobWhen = "manual";
    const rules = [
        {if: "$GITLAB_CI == 'false'"},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData, jobWhen);
    expect(rulesResult).toEqual({when: "manual", allowFailure: true, variables: undefined});
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/1755", () => {
    const jobWhen = "manual";
    const jobAllowFailure = false;
    const rules = [
        {if: "$GITLAB_CI == 'false'"},
    ];
    const variables = {GITLAB_CI: "false"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData, jobWhen, jobAllowFailure);
    expect(rulesResult).toEqual({when: "manual", allowFailure: false, variables: undefined});
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/1252", () => {
    const rules = [
        {if: "$VAR1 == 'val1'"},
        {if: "$VAR2 == 'val2'", when: "never"},
    ];
    const variables = {VAR1: "val1", VAR2: "val2"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
});

test.concurrent.each([null, 1, true, ["a"]])("https://github.com/firecow/gitlab-ci-local/issues/1841 %j", (ruleIf) => {
    const rules = [ {if: ruleIf} as any ];
    expect(() => getRulesResult({argv, cwd: "", rules, variables: {}}, gitData))
        .toThrow(/must be a string, but got/);
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/1999 variable value ending in a backslash", () => {
    const rules = [
        {if: "$DIR == \"x\"", when: "never"},
        {when: "on_success"},
    ];
    const variables = {DIR: "C:\\builds\\"};
    const rulesResult = getRulesResult({argv, cwd: "", rules, variables}, gitData);
    expect(rulesResult).toEqual({when: "on_success", allowFailure: false, variables: undefined});
    expect(evaluateRuleIf("$DIR == $SAME", {DIR: "C:\\builds\\", SAME: "C:\\builds\\"})).toBe(true);
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/1999 backslashes are plain text", () => {
    expect(evaluateRuleIf("$A == \"a\\nb\"", {A: "a\nb"})).toBe(false);
    expect(evaluateRuleIf("$A == \"a\\nb\"", {A: "a\\nb"})).toBe(true);
    expect(evaluateRuleIf("$A == 'a\\tb'", {A: "a\\tb"})).toBe(true);
    expect(evaluateRuleIf("$A == $B", {A: "a\\nb", B: "a\nb"})).toBe(false);
    expect(evaluateRuleIf("$A =~ \"a\\nb\"", {A: "\\n"})).toBe(true);
    expect(evaluateRuleIf("$A =~ $B", {A: "v12", B: "/^v\\d+$/"})).toBe(true);
    expect(evaluateRuleIf("$A =~ $B", {A: "x\\y", B: "/^x\\\\y$/"})).toBe(true);
});

test.concurrent("https://github.com/firecow/gitlab-ci-local/issues/1999 regex literal ending in an escaped backslash", () => {
    expect(evaluateRuleIf("$A =~ /\\\\/", {A: "C:\\builds"})).toBe(true);
    expect(evaluateRuleIf("$A =~ /\\\\/", {A: "C:/builds"})).toBe(false);
    expect(evaluateRuleIf("$A !~ /\\\\/ && $B =~ /b\\\\$/i", {A: "a", B: "B\\"})).toBe(true);
});

test.concurrent("rules:exists outside a git repository", () => {
    const cwd = fs.mkdtempSync(`${os.tmpdir()}/gcl-rules-exists-`);
    fs.writeFileSync(`${cwd}/Dockerfile`, "");
    const rulesResult = getRulesResult({argv, cwd, rules: [{exists: ["Dockerfile"]}], variables: {}}, gitData);
    fs.removeSync(cwd);
    expect(rulesResult.when).toEqual("on_success");
});
