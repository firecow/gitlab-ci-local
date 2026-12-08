import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import assert, {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("no-script <test-job>", async () => {
    try {
        const writeStreams = new WriteStreamsMock();
        await handler({
            cwd: "tests/test-cases/no-script",
            job: ["test-job"],
            stateDir: ".gitlab-ci-local-no-script",
        }, writeStreams);
        expect(true).toBe(false);
    } catch (e) {
        assert.ok(e instanceof AssertionError, "e is not instanceof Error");
        expect(e.message).toBe(chalk`{blueBright test-job} must have script specified`);
    }
});
