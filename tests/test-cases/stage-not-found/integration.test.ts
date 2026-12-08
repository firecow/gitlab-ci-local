import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import assert, {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("stage-not-found <test-job>", async () => {
    try {
        const writeStreams = new WriteStreamsMock();
        await handler({
            cwd: "tests/test-cases/stage-not-found",
            job: ["test-job"],
            stateDir: ".gitlab-ci-local-stage-not-found",
        }, writeStreams);
        expect(true).toBe(false);
    } catch (e) {
        assert.ok(e instanceof AssertionError, "e is not instanceof AssertionError");
        expect(e.message).toBe(chalk`{yellow stage:invalid} not found for {blueBright test-job}`);
    }
});
