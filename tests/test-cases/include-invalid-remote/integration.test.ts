import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("include-invalid-remote", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, {status: 404}));
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/include-invalid-remote",
        stateDir: ".gitlab-ci-local-include-invalid-remote",
    }, writeStreams).then(() => null, (error: unknown) => error);
    fetchSpy.mockRestore();
    expect(e).toBeInstanceOf(AssertionError);

    const msg = [
        "Remote include could not be fetched https://gitlab.com/firecow/gitlab-ci-local-includes/-/raw/master/.itlab-http.yml",
        "Error: Request failed with status code 404",
    ];
    expect(e.message).toBe(msg.join("\n"));
});
