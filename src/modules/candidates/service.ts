import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { replaceCandidateSkills } from "@/modules/candidates/skills";
import { refreshCandidateSearchVector } from "@/modules/candidates/search-vector";
import type { CandidateSelfProfileInput } from "@/modules/candidates/schemas";
import { decimalToNumber, fullName } from "@/lib/format";
import { auditChanges, changedFields } from "@/modules/audit/changes";
import { candidateActor, recordAudit } from "@/modules/audit/record";

/** Maps validated profile fields to Prisma columns. */
function profileData(input: CandidateSelfProfileInput) {
  return {
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone,
    alternatePhone: input.alternatePhone ?? null,
    country: input.country,
    state: input.state ?? null,
    city: input.city ?? null,
    postalCode: input.postalCode?.toUpperCase() ?? null,
    linkedinUrl: input.linkedinUrl ?? null,
    professionalTitle: input.professionalTitle ?? null,
    currentTitle: input.currentTitle ?? null,
    currentEmployer: input.currentEmployer ?? null,
    totalExperienceYears: input.totalExperienceYears ?? null,
    relevantExperienceYears: input.relevantExperienceYears ?? null,
    highestQualification: input.highestQualification ?? null,
    education: input.education ?? null,
    certifications: input.certifications,
    preferredJobTitles: input.preferredJobTitles,
    preferredLocations: input.preferredLocations,
    preferredWorkArrangements: input.preferredWorkArrangements,
    preferredEmploymentTypes: input.preferredEmploymentTypes,
    expectedCompensation: input.expectedCompensation ?? null,
    compensationType: input.compensationType ?? null,
    currency: input.currency ?? null,
    noticePeriodDays: input.noticePeriodDays ?? null,
    availableFrom: input.availableFrom ?? null,
    workAuthCountry: input.workAuthCountry ?? null,
    workAuthStatus: input.workAuthStatus ?? null,
  } satisfies Prisma.CandidateProfileUpdateInput;
}

const auditProfileInclude = { user: true, skills: { include: { skill: true } } } as const;

/** Profile fields compared for the audit logs. Only the names of changed fields are kept (personal details). */
function profileAuditView(p: Prisma.CandidateProfileGetPayload<{ include: typeof auditProfileInclude }>) {
  const skills = (level: "PRIMARY" | "SECONDARY") => p.skills.filter((s) => s.level === level).map((s) => s.skill.name).sort();
  return {
    Name: fullName(p), Phone: [p.phone, p.alternatePhone], Location: [p.country, p.state, p.city, p.postalCode], LinkedIn: p.linkedinUrl,
    "Professional title": p.professionalTitle, "Current job": [p.currentTitle, p.currentEmployer], Experience: [p.totalExperienceYears, p.relevantExperienceYears],
    Education: [p.highestQualification, p.education], Certifications: p.certifications, Skills: [skills("PRIMARY"), skills("SECONDARY")],
    Preferences: [p.preferredJobTitles, p.preferredLocations, p.preferredWorkArrangements, p.preferredEmploymentTypes],
    Compensation: [decimalToNumber(p.expectedCompensation), p.compensationType, p.currency], Availability: [p.noticePeriodDays, p.availableFrom],
    "Work authorization": [p.workAuthCountry, p.workAuthStatus],
  };
}

/** Candidate updating their own profile. Earlier application snapshots are untouched. */
export async function updateOwnProfile(candidateId: string, input: CandidateSelfProfileInput): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM candidate_profiles WHERE id = ${candidateId}::uuid FOR UPDATE`;
    const before = await tx.candidateProfile.findUniqueOrThrow({ where: { id: candidateId }, include: auditProfileInclude });
    const profile = await tx.candidateProfile.update({ where: { id: candidateId }, data: profileData(input), select: { userId: true } });
    // The account row carries the name shown in the site header; keep it in step with the profile.
    if (profile.userId) {
      await tx.user.update({ where: { id: profile.userId }, data: { firstName: input.firstName, lastName: input.lastName } });
    }
    await replaceCandidateSkills(tx, candidateId, input.primarySkills, input.secondarySkills);
    await refreshCandidateSearchVector(candidateId, tx);

    const after = await tx.candidateProfile.findUniqueOrThrow({ where: { id: candidateId }, include: auditProfileInclude });
    const changes = auditChanges(profileAuditView(before), profileAuditView(after), "all");
    if (changes.length && after.user) {
      await recordAudit(tx, {
        actor: candidateActor(after.user), module: "candidates", action: "UPDATE", entityId: candidateId, recordRef: after.displayId, recordName: fullName(after),
        description: `Updated ${changedFields(changes)} of their own profile`, changes,
      });
    }
  });
}
