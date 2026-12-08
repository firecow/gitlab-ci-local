import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";
import {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("needs-invalid-stage <build-job> --needs", async () => {
    const writeStreams = new WriteStreamsMock();
    const e: any = await handler({
        cwd: "tests/test-cases/needs-invalid-stage",
        job: ["build-job"],
        stateDir: ".gitlab-ci-local-needs-invalid-stage",
    }, writeStreams).then(() => null, (error: unknown) => error);
    expect(e).toBeInstanceOf(AssertionError);
    expect(e.message).toBe(chalk`needs: [{blueBright test-job}] for {blueBright build-job} is in a future stage`);
});
