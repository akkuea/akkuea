import "@/test/setup-dom";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ButtonHTMLAttributes, ReactNode } from "react";

const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");

mock.module("framer-motion", () => {
  const MotionButton = ({
    children,
    whileHover: _whileHover,
    whileTap: _whileTap,
    ...props
  }: Record<string, unknown>) => (
    <button {...(props as ButtonHTMLAttributes<HTMLButtonElement>)}>
      {children as ReactNode}
    </button>
  );

  return {
    AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
    motion: new Proxy({}, { get: () => MotionButton }),
  };
});

const uploadDocumentMock = mock(async (_file: File, _documentType: string) => ({
  documentId: "doc-1",
  submissionId: "sub-1",
}));

mock.module("@/services/api", () => ({
  kycApi: {
    uploadDocument: uploadDocumentMock,
  },
}));

const { default: KYCForm } = await import("../KYCForm");

const originalXhr = globalThis.XMLHttpRequest;

class FakeXmlHttpRequest {
  upload: Record<string, unknown> = {};
  status = 0;
  onload: (() => void) | null = null;

  open() {
    // no-op: file selection pings the legacy upload endpoint
  }

  send() {
    // no-op
  }
}

function nextButton(container: HTMLElement): HTMLButtonElement {
  return within(container).getByRole("button", {
    name: /^next$/i,
  }) as HTMLButtonElement;
}

function setField(container: HTMLElement, name: string, value: string) {
  const field = container.querySelector<HTMLInputElement | HTMLSelectElement>(
    `[name="${name}"]`,
  );
  if (!field) throw new Error(`Missing field ${name}`);
  fireEvent.change(field, { target: { value } });
}

function fillStepOne(container: HTMLElement) {
  setField(container, "fullName", "Ada Lovelace");
  setField(container, "email", "ada@example.com");
  setField(container, "date_of_birth", "1990-01-01");
  setField(container, "nationality", "nigeria");
  setField(container, "phone_number", "+2348012345678");
  setField(container, "residential_address", "12 Example Street, Lagos");
}

function selectDocuments(container: HTMLElement) {
  const inputs =
    container.querySelectorAll<HTMLInputElement>('input[type="file"]');
  if (inputs.length < 2) throw new Error("Expected two file inputs");
  const nationalId = new File(["id"], "national-id.png", {
    type: "image/png",
  });
  const selfie = new File(["selfie"], "selfie.png", { type: "image/png" });
  fireEvent.change(inputs[0], { target: { files: [nationalId] } });
  fireEvent.change(inputs[1], { target: { files: [selfie] } });
}

async function reachSubmitStep(container: HTMLElement) {
  fillStepOne(container);
  fireEvent.click(nextButton(container));
  await waitFor(() => {
    expect(within(container).queryByText(/Upload Documents/i)).not.toBeNull();
  });

  selectDocuments(container);
  fireEvent.click(nextButton(container));
  await waitFor(() => {
    expect(
      within(container).queryByText(/Review Your Details/i),
    ).not.toBeNull();
  });

  fireEvent.click(nextButton(container));
  await waitFor(() => {
    expect(within(container).queryByText(/Final Confirmation/i)).not.toBeNull();
  });
}

describe("KYCForm", () => {
  beforeEach(() => {
    localStorage.clear();
    uploadDocumentMock.mockReset();
    // @ts-expect-error test stub for the legacy XHR in DocumentUpload
    globalThis.XMLHttpRequest = FakeXmlHttpRequest;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    globalThis.XMLHttpRequest = originalXhr;
  });

  it("uploads both documents with their document types and shows the submitted state", async () => {
    uploadDocumentMock.mockResolvedValue({
      documentId: "doc-1",
      submissionId: "sub-1",
    });

    const view = render(<KYCForm />);
    const scope = within(view.container);
    await reachSubmitStep(view.container);

    fireEvent.click(scope.getByRole("button", { name: /^submit$/i }));

    await waitFor(() => {
      expect(uploadDocumentMock).toHaveBeenCalledTimes(2);
    });

    expect(uploadDocumentMock.mock.calls[0][1]).toBe("national_id");
    expect(uploadDocumentMock.mock.calls[1][1]).toBe("other");
    expect(uploadDocumentMock.mock.calls[0][0]).toBeInstanceOf(File);
    expect(uploadDocumentMock.mock.calls[1][0]).toBeInstanceOf(File);

    await waitFor(() => {
      expect(scope.queryByText(/Verification Pending/i)).not.toBeNull();
    });
  });

  it("shows the API error and does not show the submitted state when an upload fails", async () => {
    uploadDocumentMock
      .mockResolvedValueOnce({
        documentId: "doc-1",
        submissionId: "sub-1",
      })
      .mockRejectedValueOnce(new Error("File too large"));

    const view = render(<KYCForm />);
    const scope = within(view.container);
    await reachSubmitStep(view.container);

    fireEvent.click(scope.getByRole("button", { name: /^submit$/i }));

    await waitFor(() => {
      expect(scope.queryByText(/File too large/i)).not.toBeNull();
    });
    expect(scope.queryByText(/Verification Pending/i)).toBeNull();
    expect(scope.queryByText(/Final Confirmation/i)).not.toBeNull();
  });

  it("never writes personal fields to localStorage while typing", async () => {
    const view = render(<KYCForm />);
    fillStepOne(view.container);

    const stored = JSON.stringify(
      Object.fromEntries(
        Array.from({ length: localStorage.length }, (_, index) => {
          const key = localStorage.key(index) as string;
          return [key, localStorage.getItem(key)];
        }),
      ),
    );

    expect(stored).not.toContain("Ada Lovelace");
    expect(stored).not.toContain("ada@example.com");
    expect(stored).not.toContain("1990-01-01");
    expect(stored).not.toContain("nigeria");
    expect(stored).not.toContain("+2348012345678");
    expect(stored).not.toContain("12 Example Street, Lagos");
    expect(stored).not.toContain("fullName");
    expect(stored).not.toContain("email");
  });
});
