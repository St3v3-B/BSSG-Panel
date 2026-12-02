// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProblemHelpView } from "@/app/_components/server/problem-help";
import { LocaleProvider } from "@/app/_lib/i18n";

afterEach(cleanup);
const view = (data: Parameters<typeof ProblemHelpView>[0]["data"]) => render(<LocaleProvider initial="nl"><ProblemHelpView data={data} /></LocaleProvider>);

describe("ProblemHelpView", () => {
  it("toont oorzaak, detail (als tekst) en stap", () => {
    view({ crashedAt: new Date(), exitCode: 1, problems: [{ code: "plugin_error", detail: "<b>Foo.jar</b>" }] });
    expect(screen.getByTestId("problem-plugin_error").textContent).toContain("<b>Foo.jar</b>");
    expect(screen.getByTestId("problem-help").textContent).toContain("Werk de plugin bij");
  });
  it("onbekende oorzaak: verwijst naar de console; geen crash: niets", () => {
    view({ crashedAt: new Date(), exitCode: null, problems: [] });
    expect(screen.getByTestId("problem-help").textContent).toContain("herkennen de oorzaak niet");
    cleanup();
    view({ crashedAt: null, exitCode: null, problems: [] });
    expect(screen.queryByTestId("problem-help")).toBeNull();
  });
});
