import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { uuid } from "@/lib/validation";
import { getStaffContext } from "@/modules/access-control/context";
import { PERMISSIONS } from "@/modules/access-control/permissions";
import { applicationScopeWhere } from "@/modules/access-control/scope";
import { candidateActor, recordAuditSafely, staffActor, type AuditEntry } from "@/modules/audit/record";
import { getCandidateContext } from "@/modules/auth/session";
import { createSignedDownloadUrl } from "@/modules/documents/storage";

const noStore = { "Cache-Control": "no-store" };

function deny(status: 403 | 404) {
  return new NextResponse(status === 404 ? "Not found" : "Forbidden", { status, headers: noStore });
}

/**
 * Secure document access. Authorizes the caller, then redirects to a signed URL
 * that expires after 60 seconds. Files are never publicly reachable.
 *   - Candidates: only their own documents.
 *   - Staff: application documents only, with "document.view", "application.view" and
 *     access to the application (job scope). Profile-only documents are candidate-private.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ documentId: string }> }) {
  const parsedId = uuid.safeParse((await params).documentId);
  if (!parsedId.success) return deny(404);

  const doc = await prisma.document.findUnique({ where: { id: parsedId.data } });
  if (!doc || doc.status !== "ACTIVE") return deny(404);
  const inline = request.nextUrl.searchParams.get("inline") === "1" && doc.mimeType === "application/pdf";

  const staff = await getStaffContext();
  let opened: AuditEntry | null = null;
  if (staff) {
    const entry = { actor: staffActor(staff), module: "case-files" as const, action: "DOWNLOAD" as const, entityId: doc.id };
    // The document's name is left out: a refusal must not reveal it in the user's own log.
    const refuse = async () => {
      await recordAuditSafely({ ...entry, status: "FAILED", description: "Tried to open a document", reason: "You do not have access to this document." });
      return deny(403);
    };
    if (!staff.can(PERMISSIONS.DOCUMENT_VIEW) || !staff.can(PERMISSIONS.APPLICATION_VIEW)) return refuse();
    if (!doc.applicationId) return refuse();
    const application = await prisma.application.findFirst({
      where: { AND: [{ id: doc.applicationId }, applicationScopeWhere(staff)] },
      select: { displayId: true },
    });
    if (!application) return refuse();
    opened = { ...entry, recordRef: application.displayId, recordName: doc.fileName, description: `${inline ? "Viewed" : "Downloaded"} ${doc.fileName} from application ${application.displayId}` };
  } else {
    const candidate = await getCandidateContext();
    if (!candidate) return deny(403);
    if (doc.candidateId !== candidate.profile.id) {
      await recordAuditSafely({
        actor: candidateActor(candidate.user), module: "case-files", action: "DOWNLOAD", status: "FAILED", entityId: doc.id,
        description: "Tried to open a document", reason: "You do not have access to this document.",
      });
      return deny(403);
    }
  }

  const url = await createSignedDownloadUrl(doc.storagePath, doc.fileName, 60);
  if (opened) await recordAuditSafely(opened);
  // Supabase adds ?download=<name> to force a download; strip it to open PDFs in the browser.
  const target = new URL(url);
  if (inline) target.searchParams.delete("download");
  return NextResponse.redirect(target, { status: 303, headers: noStore });
}
