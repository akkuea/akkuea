/* eslint-disable @typescript-eslint/no-unused-vars */
import "@/test/setup-dom";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import type { HTMLAttributes, ReactNode } from "react";

// ---------------------------------------------------------------------------
// framer-motion: passthrough so the header renders without animation.
// ---------------------------------------------------------------------------
mock.module("framer-motion", () => {
  const passthrough = ({
    children,
    initial: _initial,
    animate: _animate,
    exit: _exit,
    transition: _transition,
    variants: _variants,
    layoutId: _layoutId,
    whileInView: _whileInView,
    viewport: _viewport,
    ...props
  }: HTMLAttributes<HTMLElement> & Record<string, unknown>) => (
    <div {...props}>{children}</div>
  );
  const passthroughHeader = ({
    children,
    initial: _initial,
    animate: _animate,
    exit: _exit,
    transition: _transition,
    variants: _variants,
    ...props
  }: HTMLAttributes<HTMLElement> & Record<string, unknown>) => (
    <header {...props}>{children}</header>
  );

  return {
    AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
    motion: new Proxy(
      { header: passthroughHeader, div: passthrough },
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
// Routing: Link renders an <a>, usePathname returns a controllable value.
// ---------------------------------------------------------------------------
let currentPathname = "/";
mock.module("@/i18n/routing", () => ({
  usePathname: () => currentPathname,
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
// Theme, sub-components: stubs.
// ---------------------------------------------------------------------------
mock.module("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "dark", toggleTheme: () => {} }),
}));

mock.module("@/components/layout/BrandLogo", () => ({
  BrandLogo: () => <div data-testid="brand-logo" />,
}));

mock.module("@/components/layout/WalletStatusWidget", () => ({
  WalletStatusWidget: () => <div data-testid="wallet-widget" />,
}));

mock.module("@/components/layout/LanguageSelector", () => ({
  LanguageSelector: () => <div data-testid="lang-selector" />,
}));

// ---------------------------------------------------------------------------
// useGameWallet: controlled mock — override per test.
// ---------------------------------------------------------------------------
const mockUseGameWallet = mock(() => ({
  isConnected: false,
  wallet: { address: "" },
}));

mock.module("@/components/auth/hooks", () => ({
  useGameWallet: mockUseGameWallet,
}));

// ---------------------------------------------------------------------------
// pilotAllyAddress / PilotAllyNotConfiguredError: controlled mock.
// ---------------------------------------------------------------------------
class PilotAllyNotConfiguredError extends Error {
  constructor() {
    super("NEXT_PUBLIC_PILOT_ALLY_ADDRESS is not set.");
    this.name = "PilotAllyNotConfiguredError";
  }
}

const mockPilotAllyAddress = mock<() => string>(() => {
  throw new PilotAllyNotConfiguredError();
});

mock.module("@/services/pilot/config", () => ({
  pilotAllyAddress: mockPilotAllyAddress,
  PilotAllyNotConfiguredError,
}));

// ---------------------------------------------------------------------------
// Load modules after all mocks are in place.
// ---------------------------------------------------------------------------
const { act, cleanup, render } = await import("@testing-library/react");
const { Navbar } = await import("../Navbar");

const ALLY_ADDRESS = "GALLYADDRXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const OTHER_ADDRESS = "GOTHERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

function renderNavbar() {
  return render(<Navbar />);
}

beforeEach(() => {
  currentPathname = "/";
  mockUseGameWallet.mockReturnValue({
    isConnected: false,
    wallet: { address: "" },
  });
  mockPilotAllyAddress.mockImplementation(() => {
    throw new PilotAllyNotConfiguredError();
  });
});

afterEach(() => {
  cleanup();
});

describe("Navbar - pilot links", () => {
  it("shows the Pilot investor link on desktop", () => {
    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/investor");
  });

  it("shows the Pilot onboarding link on desktop", () => {
    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/onboarding");
  });

  it("shows Pilot investor and onboarding links in the mobile menu after toggle", async () => {
    const { getByLabelText, getAllByRole } = renderNavbar();

    await act(async () => {
      getByLabelText("Toggle menu").click();
    });

    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/investor");
    expect(hrefs).toContain("/pilot/onboarding");
  });

  it("marks the active pilot route with the active style", () => {
    currentPathname = "/pilot/investor";
    const { getAllByRole } = renderNavbar();

    const investorLink = getAllByRole("link").find(
      (l) => l.getAttribute("href") === "/pilot/investor",
    );
    expect(investorLink).toBeDefined();
    expect(investorLink!.className).toContain("text-white");
  });
});

describe("Navbar - ally link visibility", () => {
  it("hides the ally link when no wallet is connected", () => {
    mockPilotAllyAddress.mockReturnValue(ALLY_ADDRESS);
    mockUseGameWallet.mockReturnValue({
      isConnected: false,
      wallet: { address: "" },
    });

    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).not.toContain("/pilot/ally");
  });

  it("hides the ally link when the connected wallet does not match", () => {
    mockPilotAllyAddress.mockReturnValue(ALLY_ADDRESS);
    mockUseGameWallet.mockReturnValue({
      isConnected: true,
      wallet: { address: OTHER_ADDRESS },
    });

    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).not.toContain("/pilot/ally");
  });

  it("shows the ally link when the connected wallet matches the configured ally address", () => {
    mockPilotAllyAddress.mockReturnValue(ALLY_ADDRESS);
    mockUseGameWallet.mockReturnValue({
      isConnected: true,
      wallet: { address: ALLY_ADDRESS },
    });

    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/ally");
  });

  it("matches the ally address case-insensitively", () => {
    mockPilotAllyAddress.mockReturnValue(ALLY_ADDRESS.toUpperCase());
    mockUseGameWallet.mockReturnValue({
      isConnected: true,
      wallet: { address: ALLY_ADDRESS.toLowerCase() },
    });

    const { getAllByRole } = renderNavbar();
    const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toContain("/pilot/ally");
  });

  it("hides the ally link and does not throw when the ally address is unset", () => {
    mockPilotAllyAddress.mockImplementation(() => {
      throw new PilotAllyNotConfiguredError();
    });
    mockUseGameWallet.mockReturnValue({
      isConnected: true,
      wallet: { address: ALLY_ADDRESS },
    });

    expect(() => {
      const { getAllByRole } = renderNavbar();
      const hrefs = getAllByRole("link").map((l) => l.getAttribute("href"));
      expect(hrefs).not.toContain("/pilot/ally");
    }).not.toThrow();
  });
});

afterAll(() => {
  mock.restore();
});
