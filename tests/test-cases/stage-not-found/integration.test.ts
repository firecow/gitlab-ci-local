import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("stage-not-found <test-job>", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/stage-not-found",
        job: ["test-job"],
        stateDir: ".gitlab-ci-local-stage-not-found",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`{yellow stage:invalid} not found for {blueBright test-job}`);
});
