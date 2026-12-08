import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("--container-executable some_unexisting_executable", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/container-executable",
        containerExecutable: "some_unexisting_executable",
        stateDir: ".gitlab-ci-local-container-executable",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toEqual(expect.stringContaining("Command failed with ENOENT: some_unexisting_executable"));
});