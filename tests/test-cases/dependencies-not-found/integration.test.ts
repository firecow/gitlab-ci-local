import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";
import {AssertionError} from "assert";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("dependencies-not-found <test-job>", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/dependencies-not-found",
        job: ["test-job"],
        stateDir: ".gitlab-ci-local-dependencies-not-found",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`dependencies: [{blueBright invalid}] for {blueBright test-job} cannot be found`);
});
