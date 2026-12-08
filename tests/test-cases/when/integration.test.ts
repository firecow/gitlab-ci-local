import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";
import {AssertionError} from "assert";
import {assert} from "console";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("when", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/when",
        stateDir: ".gitlab-ci-local-when",
    }, writeStreams).then(() => null, (error: unknown) => error);
    assert(e instanceof AssertionError, "e is not instanceof AssertionError");
    expect(e.message).toContain("This GitLab CI configuration is invalid: jobs:test-job when:never can only be used in a rules section or workflow:rules");
});
