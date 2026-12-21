/* eslint-disable @typescript-eslint/no-unused-vars */
import "@/test/setup-dom";
import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import type { HTMLAttributes, ReactNode } from "react";

// ---------------------------------------------------------------------------
// framer-motion: passthrough so footer renders without animation code.
// ---------------------------------------------------------------------------
mock.module("framer-motion", () => {
  const passthrough = ({
    children,
    initial: _initial,
    animate: _animate,
    exit: _exit,
    transition: _transition,
    variants: _variants,
    whileInView: _whileInView,
    viewport: _viewport,
    ...props
  }: HTMLAttributes<HTMLElement> & Record<string, unknown>) => (
    <div {...props}>{children}</div>
  );

  return {
    AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
    motion: new Proxy(
      { div: passthrough, footer: passthrough },
      {
        get: (target, prop) =>
          prop in target ? target[prop as keyof typeof target] : passthrough,
      },
    ),
  };
});

// ---------------------------------------------------------------------------
// next-intl: return the message key as text.
// ---------------------------------------------------------------------------
mock.module("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

// ---------------------------------------------------------------------------
// Routing: Link renders a plain <a>.
// ---------------------------------------------------------------------------
mock.module("@/i18n/routing", () => ({
  usePathname: () => "/",
  Link: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children}
    </a>
  ),
}));

// ---------------------------------------------------------------------------
// BrandLogo stub.
// ---------------------------------------------------------------------------
mock.module("@/components/layout/BrandLogo", () => ({
  BrandLogo: () => <div data-testid="brand-logo" />,
}));

// ---------------------------------------------------------------------------
// Load modules after mocks.
// ---------------------------------------------------------------------------
const { cleanup, render } = await import("@testing-library/react");
const { Footer } = await import("../Footer");

function renderFooter() {
  return render(<Footer />);
}

afterEach(() => {
  cleanup();
});

describe("Footer - pilot operations links", () => {
  it("renders a link to the whitelist review page", () => {
    const { getAllByRole } = renderFooter();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/review/whitelist");
  });

  it("renders a link to the evidence review page", () => {
    const { getAllByRole } = renderFooter();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/review/evidence");
  });

  it("renders both review links under the pilot operations section", () => {
    const { getByText, getAllByRole } = renderFooter();

    expect(getByText("Footer.pilotOperations.heading")).toBeDefined();

    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/review/whitelist");
    expect(hrefs).toContain("/pilot/review/evidence");
  });
});

afterAll(() => {
  mock.restore();
});
