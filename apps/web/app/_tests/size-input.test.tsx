// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SizeInput } from "@/app/_components/ui/size-input";
import { LocaleProvider, type Locale } from "@/app/_lib/i18n";
import { defaultUnit, emitValue, parseSize, SIZE_UNIT_KEY, sizeLabel, sizeText, stepSize } from "@/app/_lib/size";

describe("omrekening GB/MB", () => {
  it("leest GB met komma of punt en rondt af op hele MB", () => {
    expect(parseSize("1,5", "GB")).toEqual({ kind: "ok", mb: 1536 });
    expect(parseSize("1.5", "GB")).toEqual({ kind: "ok", mb: 1536 });
    expect(parseSize(" 2 ", "GB")).toEqual({ kind: "ok", mb: 2048 });
    expect(parseSize("0,1", "GB")).toEqual({ kind: "ok", mb: 102 }); // 102,4 → 102
    expect(parseSize("1,0005", "GB")).toEqual({ kind: "ok", mb: 1025 }); // 1024,512 → 1025
    expect(parseSize(",5", "GB")).toEqual({ kind: "ok", mb: 512 });
    expect(parseSize("1,", "GB")).toEqual({ kind: "ok", mb: 1024 });
  });

  it("MB alleen in hele getallen", () => {
    expect(parseSize("2048", "MB")).toEqual({ kind: "ok", mb: 2048 });
    expect(parseSize("1,5", "MB")).toEqual({ kind: "invalid" });
    expect(parseSize("abc", "MB")).toEqual({ kind: "invalid" });
    expect(parseSize("1e3", "GB")).toEqual({ kind: "invalid" });
    expect(parseSize("1,2,3", "GB")).toEqual({ kind: "invalid" });
    expect(parseSize("", "GB")).toEqual({ kind: "empty" });
  });

  it("speciale waarden 0 en -1 worden niet omgerekend", () => {
    expect(parseSize("0", "GB", [0])).toEqual({ kind: "ok", mb: 0 });
    expect(parseSize("-1", "GB", [-1, 0])).toEqual({ kind: "ok", mb: -1 });
    expect(parseSize("-1", "GB")).toEqual({ kind: "ok", mb: -1024 });
    expect(sizeText(-1, "GB", "nl-NL", [-1])).toBe("-1");
    expect(sizeText(0, "GB", "nl-NL", [0])).toBe("0");
  });

  it("toont GB met het decimaalteken van de taal", () => {
    expect(sizeText(1536, "GB", "nl-NL")).toBe("1,5");
    expect(sizeText(1536, "GB", "en-GB")).toBe("1.5");
    expect(sizeText(20480, "GB", "nl-NL")).toBe("20");
    expect(sizeText(1536, "MB", "nl-NL")).toBe("1536");
    expect(sizeLabel(8192, "GB", "nl-NL")).toBe("8 GB");
    expect(sizeLabel(8192, "MB", "nl-NL")).toBe("8192 MB");
  });

  it("kiest GB voor ronde waarden vanaf 1 GB", () => {
    expect(defaultUnit(1024)).toBe("GB");
    expect(defaultUnit(1536)).toBe("GB");
    expect(defaultUnit(20000)).toBe("MB");
    expect(defaultUnit(512)).toBe("MB");
    expect(defaultUnit(null)).toBe("MB");
  });

  it("pijltjes stappen binnen min en max", () => {
    expect(stepSize(1024, 1, "GB")).toBe(1536);
    expect(stepSize(1000, 1, "GB")).toBe(1024);
    expect(stepSize(8000, 1, "GB", { max: 8192 })).toBe(8192);
    expect(stepSize(64, -1, "MB", { min: 64 })).toBe(64);
    expect(stepSize(100, 1, "MB", { step: 10 })).toBe(110);
  });

  it("geeft lege en ongeldige invoer door", () => {
    expect(emitValue({ kind: "empty" })).toBe("");
    expect(emitValue({ kind: "invalid" })).toBe("NaN");
    expect(emitValue({ kind: "ok", mb: 1536 })).toBe("1536");
  });
});

function Harness({ initial, onValue, ...props }: { initial: string; onValue?: (v: string) => void } & Partial<React.ComponentProps<typeof SizeInput>>) {
  const [v, setV] = useState(initial);
  return (
    <>
      <label htmlFor="ram">Geheugen</label>
      <SizeInput id="ram" label="Geheugen" value={v} onChange={(x) => (setV(x), onValue?.(x))} {...props} />
      <output data-testid="mb">{v}</output>
      <button type="button" onClick={() => setV("4096")}>
        extern
      </button>
    </>
  );
}

const renderIn = (ui: React.ReactElement, locale: Locale = "nl") => render(<LocaleProvider initial={locale}>{ui}</LocaleProvider>);
const field = () => screen.getByLabelText("Geheugen") as HTMLInputElement;
const mb = () => screen.getByTestId("mb").textContent;
const unitBtn = (u: "GB" | "MB") => screen.getByRole("button", { name: new RegExp(`^${u}`) });

describe("SizeInput", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => (cleanup(), localStorage.clear()));

  it("toont een ronde waarde in GB en geeft MB door", () => {
    renderIn(<Harness initial="2048" />);
    expect(field().value).toBe("2");
    expect(unitBtn("GB").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("group", { name: "Eenheid voor Geheugen" })).toBeTruthy();
    fireEvent.change(field(), { target: { value: "1,5" } });
    expect(mb()).toBe("1536");
    expect(field().value).toBe("1,5");
    expect(screen.getByText("= 1.536 MB")).toBeTruthy();
  });

  it("springt niet tijdens het typen en normaliseert bij blur", () => {
    renderIn(<Harness initial="2048" />);
    fireEvent.change(field(), { target: { value: "1.50" } });
    expect(field().value).toBe("1.50");
    expect(mb()).toBe("1536");
    fireEvent.change(field(), { target: { value: "" } });
    expect(field().value).toBe("");
    expect(mb()).toBe("");
    fireEvent.change(field(), { target: { value: "3." } });
    expect(field().value).toBe("3.");
    fireEvent.blur(field());
    expect(field().value).toBe("3");
    expect(mb()).toBe("3072");
  });

  it("de wissel behoudt de waarde en wordt onthouden", () => {
    renderIn(<Harness initial="1536" />);
    fireEvent.click(unitBtn("MB"));
    expect(field().value).toBe("1536");
    expect(mb()).toBe("1536");
    expect(localStorage.getItem(SIZE_UNIT_KEY)).toBe("MB");
    fireEvent.change(field(), { target: { value: "1000" } });
    fireEvent.click(unitBtn("GB"));
    expect(field().value).toBe("0,977");
    expect(mb()).toBe("1000");
    expect(localStorage.getItem(SIZE_UNIT_KEY)).toBe("GB");
  });

  it("niet-ronde waarden in MB, tenzij GB eerder gekozen is", () => {
    const { unmount } = renderIn(<Harness initial="20000" />);
    expect(field().value).toBe("20000");
    unmount();
    localStorage.setItem(SIZE_UNIT_KEY, "GB");
    renderIn(<Harness initial="20480" />);
    expect(field().value).toBe("20");
  });

  it("alle velden wisselen samen", () => {
    renderIn(
      <>
        <SizeInput id="a" label="A" value="2048" onChange={() => {}} />
        <SizeInput id="b" label="B" value="4096" onChange={() => {}} />
      </>,
    );
    const a = document.getElementById("a") as HTMLInputElement;
    const b = document.getElementById("b") as HTMLInputElement;
    expect([a.value, b.value]).toEqual(["2", "4"]);
    fireEvent.click(screen.getAllByRole("button", { name: /^MB/ })[0]!);
    expect([a.value, b.value]).toEqual(["2048", "4096"]);
  });

  it("een waarde van buiten vervangt de tekst", () => {
    renderIn(<Harness initial="" />);
    expect(field().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "extern" }));
    expect(field().value).toBe("4");
  });

  it("toont grenzen in de gekozen eenheid", () => {
    renderIn(<Harness initial="2048" min={64} max={8192} showBounds />);
    expect(screen.getByText(/64 MB tot 8 GB/)).toBeTruthy();
    fireEvent.click(unitBtn("MB"));
    expect(screen.getByText(/64 MB tot 8192 MB/)).toBeTruthy();
    expect(field().getAttribute("aria-valuemax")).toBe("8192");
  });

  it("speciale waarden blijven tekst en worden niet omgerekend", () => {
    localStorage.setItem(SIZE_UNIT_KEY, "GB");
    renderIn(<Harness initial="-1" special={{ [-1]: "onbeperkt", 0: "geen" }} />);
    expect(field().value).toBe("-1");
    expect(screen.getByText("onbeperkt")).toBeTruthy();
    fireEvent.change(field(), { target: { value: "0" } });
    expect(mb()).toBe("0");
    expect(screen.getByText("geen")).toBeTruthy();
    fireEvent.change(field(), { target: { value: "-1" } });
    expect(mb()).toBe("-1");
    fireEvent.change(field(), { target: { value: "2" } });
    expect(mb()).toBe("2048");
  });

  it("ongeldige invoer geeft NaN door; pijltjes stappen", () => {
    renderIn(<Harness initial="2048" max={2560} />);
    fireEvent.change(field(), { target: { value: "abc" } });
    expect(mb()).toBe("NaN");
    expect(field().value).toBe("abc");
    fireEvent.change(field(), { target: { value: "2" } });
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    expect(mb()).toBe("2560");
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    expect(mb()).toBe("2560");
    expect(field().value).toBe("2,5");
  });

  it("Engels: punt als decimaalteken", () => {
    renderIn(<Harness initial="1536" />, "en");
    expect(field().value).toBe("1.5");
    expect(screen.getByRole("group", { name: "Unit for Geheugen" })).toBeTruthy();
    act(() => {
      fireEvent.change(field(), { target: { value: "2,25" } });
    });
    expect(mb()).toBe("2304");
  });
});
