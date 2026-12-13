import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("variable-null <test-job>", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/variables-null",
        job: ["test-job"],
        stateDir: ".gitlab-ci-local-variables-null",
    }, writeStreams);

    const expected = chalk`
{blueBright test-job} {green $ echo \"EMPTY_GLOBAL_VAR:\${EMPTY_GLOBAL_VAR\}\"}
{blueBright test-job} {greenBright >} EMPTY_GLOBAL_VAR:
{blueBright test-job} {green $ echo \"EMPTY_JOB_VAR:\${EMPTY_JOB_VAR\}\"}
{blueBright test-job} {greenBright >} EMPTY_JOB_VAR:`;

    expect(writeStreams.stdoutLines.join("\n")).toContain(expected);
});

test.concurrent("variable-null <test-job> description without value", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/variables-null",
        job: ["test-job"],
        stateDir: ".gitlab-ci-local-variables-null-description",
    }, writeStreams);

    const expected = [
        chalk`{blueBright test-job} {greenBright >} DESCRIPTION_ONLY_VAR:`,
        chalk`{blueBright test-job} {greenBright >} DESCRIPTION_ONLY_NO_EXPAND_VAR:`,
    ];
    expect(writeStreams.stdoutLines).toEqual(expect.arrayContaining(expected));
});
