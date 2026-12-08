import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("invalid-stages", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/invalid-stages",
        stateDir: ".gitlab-ci-local-invalid-stages",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`{yellow stages:} must be an array`);
});
