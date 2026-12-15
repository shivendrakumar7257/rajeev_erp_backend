import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { resetHrBootstrapCacheForTests } from '../src/modules/hr/hr.bootstrap';
import { resetModuleRegistryCacheForTests } from '../src/services/module-registry.service';
import {
  createMigratedTestPrisma,
  extractTempPasswordFromEmail,
  onboardAndGetAccessToken,
  RecordingEmailSender,
  RecordingOtpSender,
  RecordingSmsSender,
  seedCompanyAndSuperAdmin,
} from './helpers/pg-test-helper';

describe('Phase 6: Recruitment Management (PostgreSQL Integration)', () => {
  let prisma: PrismaClient;
  let emailSender: RecordingEmailSender;
  let smsSender: RecordingSmsSender;
  let otpSender: RecordingOtpSender;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    resetEnvCacheForTests();
    resetHrBootstrapCacheForTests();
    resetModuleRegistryCacheForTests();

    prisma = await createMigratedTestPrisma();
    emailSender = new RecordingEmailSender();
    smsSender = new RecordingSmsSender();
    otpSender = new RecordingOtpSender();
    app = createApp({ prisma, otpSender, emailSender, smsSender });
  }, 60_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  it('covers complete recruitment pipeline: vacancies, workflow approvals, candidates, duplicate detection, applications, screening, interviews, feedback auth, offers PDF, conversion idempotency, position limits, feature RBAC, and dashboard', async () => {
    const { superAdminToken } = await seedCompanyAndSuperAdmin(app, prisma);

    // 1. Setup Departments, Branches, Designations, and Employees (Recruiter, Approver, Interviewer, Bystander)
    const hrDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Human Resources', code: 'HR' });
    expect(hrDeptRes.status).toBe(201);
    const hrDeptId = hrDeptRes.body.department.id;

    const clinicalDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Homeopathy Clinical', code: 'CLINIC' });
    expect(clinicalDeptRes.status).toBe(201);
    const clinicalDeptId = clinicalDeptRes.body.department.id;

    const branchRes = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Ranchi Flagship Clinic',
        branchType: 'CLINIC',
        addressLine1: 'Main Road',
        city: 'Ranchi',
        state: 'Jharkhand',
        pinCode: '834001',
        contactNumber: '+919800002001',
        email: 'ranchi@abhi.test',
      });
    expect(branchRes.status).toBe(201);
    const branchId = branchRes.body.branch.id;

    await request(app)
      .post(`/api/branches/${branchId}/departments`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentIds: [hrDeptId, clinicalDeptId] });

    const desigRes = await request(app)
      .post('/api/designations')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'BHMS Resident Doctor', code: 'BHMS_RES', departmentId: clinicalDeptId });
    expect(desigRes.status).toBe(201);
    const desigId = desigRes.body.designation.id;

    const createEmp = async (
      name: string,
      email: string,
      mobileNumber: string,
      departmentId: string,
    ) => {
      const res = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name,
          email,
          mobileNumber,
          address: 'Clinic Campus Ranchi',
          designationId: desigId,
          departmentId,
          branchId,
          bloodGroup: 'A+',
        });
      expect(res.status).toBe(201);
      const sentEmail = [...emailSender.sent].reverse().find((m) => m.to === email);
      const tempPass = extractTempPasswordFromEmail(sentEmail!.text);
      const token = await onboardAndGetAccessToken(app, email, tempPass);
      return {
        id: res.body.employee.id as string,
        userId: res.body.employee.userId as string,
        token,
      };
    };

    const hrLead = await createEmp('HR Recruiter', 'recruiter@abhi.test', '+919822200001', hrDeptId);
    const hiringDirector = await createEmp('Medical Director', 'director@abhi.test', '+919822200002', clinicalDeptId);
    const panelInterviewer = await createEmp('Senior Physician', 'panel@abhi.test', '+919822200003', clinicalDeptId);
    const unrelatedEmp = await createEmp('Junior Dispenser', 'bystander@abhi.test', '+919822200004', clinicalDeptId);

    // Bootstrap HR modules & grant branch feature permissions to hrLead (everything except OFFER APPROVE)
    await request(app)
      .post('/api/hr/bootstrap')
      .set('Authorization', `Bearer ${superAdminToken}`);

    const modulesRes = await request(app)
      .get('/api/modules')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(modulesRes.status).toBe(200);
    const recruitmentMod = modulesRes.body.items.find((m: any) => m.code === 'HR_RECRUITMENT');
    expect(recruitmentMod).toBeTruthy();
    expect(recruitmentMod.features.length).toBeGreaterThanOrEqual(12);

    const featureMap = new Map<string, string>(
      recruitmentMod.features.map((f: any) => [f.code, f.id]),
    );

    // Configure branch permissions for hrLead (READ/WRITE/EDIT/APPROVE on non-offer, NO APPROVE on OFFER_LETTER_MANAGEMENT!)
    const nonOfferFeatureCodes = [
      'RECRUITMENT_DASHBOARD',
      'VACANCY_MANAGEMENT',
      'CANDIDATE_MANAGEMENT',
      'CANDIDATE_DOCUMENTS',
      'APPLICATION_MANAGEMENT',
      'CANDIDATE_SCREENING',
      'INTERVIEW_SCHEDULING',
      'INTERVIEW_FEEDBACK',
      'CANDIDATE_SELECTION',
      'CANDIDATE_CONVERSION',
      'RECRUITMENT_REPORTS',
    ];
    const permEntries = [
      ...nonOfferFeatureCodes.map((code) => ({
        departmentId: hrDeptId,
        moduleId: recruitmentMod.id,
        featureId: featureMap.get(code),
        canRead: true,
        canWrite: true,
        canEdit: true,
        canApprove: true,
      })),
      {
        departmentId: hrDeptId,
        moduleId: recruitmentMod.id,
        featureId: featureMap.get('OFFER_LETTER_MANAGEMENT'),
        canRead: true,
        canWrite: true,
        canEdit: true,
        canApprove: false,
      },
    ];

    const hrPermRes = await request(app)
      .put(`/api/employees/${hrLead.id}/branch-permissions`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        branchId,
        permissions: permEntries,
      });
    expect(hrPermRes.status).toBe(200);

    // Verify Admin Access Overview endpoint works
    const accessOverRes = await request(app)
      .get('/api/hr/recruitment/access-overview')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(accessOverRes.status).toBe(200);

    // 2. Configure Phase 5 Workflows for Vacancy Approval, Candidate Selection, and Offer Approval
    const createRecWf = async (name: string, requestType: string) => {
      const res = await request(app)
        .post('/api/workflows')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name,
          applicableModule: 'HR_RECRUITMENT',
          requestType,
          branchId,
          steps: [
            {
              stepNumber: 1,
              stepName: 'Director Approval',
              approverType: 'SPECIFIC_EMPLOYEE',
              assignedEmployeeId: hiringDirector.id,
              isMandatory: true,
            },
          ],
        });
      expect(res.status).toBe(201);
      return res.body.workflow.id as string;
    };

    await createRecWf('Vacancy Approval WF', 'VACANCY_APPROVAL');
    await createRecWf('Selection Approval WF', 'CANDIDATE_SELECTION');
    await createRecWf('Offer Approval WF', 'OFFER_APPROVAL');

    // 3. Create Vacancies (VAC-0001 with 1 open position, VAC-0002 with 1 open position)
    const vac1Res = await request(app)
      .post('/api/hr/recruitment/vacancies')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        jobTitle: 'Resident Homoeopathy Physician',
        designationId: desigId,
        departmentId: clinicalDeptId,
        branchId,
        openPositions: 1,
        employmentType: 'FULL_TIME',
        minQualification: 'BHMS',
        requiredExperience: 2,
        requiredSkills: ['Classical Homoeopathy', 'Case Taking'],
        jobDescription: 'Handle outpatient consultations and remedy dispensing.',
        responsibilities: 'OPD consultations, patient follow-ups, case documentation.',
        minSalary: 35000,
        maxSalary: 50000,
        hiringManagerId: hiringDirector.id,
        recruitmentOwnerId: hrLead.id,
      });
    expect(vac1Res.status).toBe(201);
    expect(vac1Res.body.vacancy.vacancyCode).toBe('VAC-0001');
    const vac1Id = vac1Res.body.vacancy.id;

    // Submit VAC-0001 for Phase 5 approval -> Hiring Director approves -> Open Vacancy!
    const vacSubmitRes = await request(app)
      .post(`/api/hr/recruitment/vacancies/${vac1Id}/submit`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ remarks: 'Urgent OPD doctor requirement' });
    expect(vacSubmitRes.status).toBe(200);
    expect(vacSubmitRes.body.approvalRequestId).toBeTruthy();

    const vacAppRes = await request(app)
      .post(`/api/approvals/${vacSubmitRes.body.approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${hiringDirector.token}`)
      .send({ remarks: 'Approved headcount' });
    expect(vacAppRes.status).toBe(200);
    expect(vacAppRes.body.approval.status).toBe('APPROVED');

    const vacOpenRes = await request(app)
      .patch(`/api/hr/recruitment/vacancies/${vac1Id}/status`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ status: 'OPEN', remarks: 'Published for applications' });
    expect(vacOpenRes.status).toBe(200);
    expect(vacOpenRes.body.vacancy.status).toBe('OPEN');

    // Second open vacancy to test multiple applications per candidate
    const vac2Res = await request(app)
      .post('/api/hr/recruitment/vacancies')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        jobTitle: 'Tele-Health Consultant',
        designationTitle: 'Homoeopathy Consultant',
        departmentId: clinicalDeptId,
        branchId,
        openPositions: 1,
        employmentType: 'CONTRACT',
        minQualification: 'BHMS / MD',
        requiredExperience: 1,
        requiredSkills: ['Online Consultation'],
        jobDescription: 'Handle tele-consultations.',
        responsibilities: 'Telemedicine care.',
      });
    expect(vac2Res.status).toBe(201);
    expect(vac2Res.body.vacancy.vacancyCode).toBe('VAC-0002');
    const vac2Id = vac2Res.body.vacancy.id;

    const vac2SubRes = await request(app)
      .post(`/api/hr/recruitment/vacancies/${vac2Id}/submit`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({});
    expect(vac2SubRes.status).toBe(200);
    const vac2AppRes = await request(app)
      .post(`/api/approvals/${vac2SubRes.body.approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${hiringDirector.token}`)
      .send({ remarks: 'Approved vac2' });
    expect(vac2AppRes.status).toBe(200);
    const vac2OpenRes = await request(app)
      .patch(`/api/hr/recruitment/vacancies/${vac2Id}/status`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ status: 'OPEN' });
    expect(vac2OpenRes.status).toBe(200);

    // 4. Candidate Management + Normalization + Duplicate Detection + Resumes
    const sourcesRes = await request(app)
      .get('/api/hr/recruitment/candidate-sources')
      .set('Authorization', `Bearer ${hrLead.token}`);
    expect(sourcesRes.status).toBe(200);
    expect(sourcesRes.body.items.length).toBeGreaterThanOrEqual(5);
    const linkedinSourceId = sourcesRes.body.items.find((s: any) => s.code === 'LINKEDIN').id;

    const cand1Res = await request(app)
      .post('/api/hr/recruitment/candidates')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        fullName: 'Dr. Ananya Verma',
        email: '  Ananya.Verma@Example.COM ',
        mobileNumber: '98765-43210',
        address: '42 Lalpur Road, Ranchi',
        city: 'Ranchi',
        state: 'Jharkhand',
        qualification: 'BHMS, MD (Homoeopathy)',
        totalExperienceYears: 3.5,
        skills: ['Repertorization', 'OPD Care'],
        sourceId: linkedinSourceId,
        consentGiven: true,
      });
    expect(cand1Res.status).toBe(201);
    expect(cand1Res.body.candidate.candidateCode).toBe('CAN-0001');
    expect(cand1Res.body.candidate.email).toBe('ananya.verma@example.com');
    expect(cand1Res.body.candidate.mobileNumber).toBe('+919876543210');
    expect(cand1Res.body.potentialDuplicates).toHaveLength(0);
    const cand1Id = cand1Res.body.candidate.id;

    // Adding second candidate with matching email/mobile flags duplicate without auto-merging
    const candDupRes = await request(app)
      .post('/api/hr/recruitment/candidates')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        fullName: 'Ananya Verma (Referral)',
        email: 'ananya.verma@example.com',
        mobileNumber: '9123456789',
        address: 'Ranchi',
      });
    expect(candDupRes.status).toBe(201);
    expect(candDupRes.body.candidate.candidateCode).toBe('CAN-0002');
    expect(candDupRes.body.candidate.duplicateFlagged).toBe(true);
    expect(candDupRes.body.potentialDuplicates).toHaveLength(1);
    const cand2Id = candDupRes.body.candidate.id;

    // Upload Candidate Resume PDF (non-confidential) & Download
    const resumePdf = Buffer.from('%PDF-1.4\n%Candidate Resume PDF\n', 'utf8');
    const docUploadRes = await request(app)
      .post(`/api/hr/recruitment/candidates/${cand1Id}/documents`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .field('documentType', 'RESUME')
      .field('documentName', 'Ananya CV')
      .attach('file', resumePdf, { filename: 'ananya-cv.pdf', contentType: 'application/pdf' });
    expect(docUploadRes.status).toBe(201);
    const candDocId = docUploadRes.body.document.id;

    const docDownloadRes = await request(app)
      .get(`/api/hr/recruitment/candidates/${cand1Id}/documents/${candDocId}/download`)
      .set('Authorization', `Bearer ${hrLead.token}`);
    expect(docDownloadRes.status).toBe(200);

    // Bystander without recruitment permissions is denied
    const unauthCandRes = await request(app)
      .get('/api/hr/recruitment/candidates')
      .set('Authorization', `Bearer ${unrelatedEmp.token}`);
    expect(unauthCandRes.status).toBe(403);

    // 5. Job Applications (multiple vacancies per candidate, duplicate active application prevention)
    const app1Res = await request(app)
      .post('/api/hr/recruitment/applications')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ candidateId: cand1Id, vacancyId: vac1Id });
    expect(app1Res.status).toBe(201);
    expect(app1Res.body.application.applicationCode).toBe('APP-0001');
    const app1Id = app1Res.body.application.id;

    const app1OtherVacRes = await request(app)
      .post('/api/hr/recruitment/applications')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ candidateId: cand1Id, vacancyId: vac2Id });
    expect(app1OtherVacRes.status).toBe(201);

    // Duplicate application for same candidate + vacancy is rejected
    const dupAppRes = await request(app)
      .post('/api/hr/recruitment/applications')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ candidateId: cand1Id, vacancyId: vac1Id });
    expect(dupAppRes.status).toBe(409);

    // Second candidate applies to VAC-0001 (used later to verify position limit enforcement)
    const app2Res = await request(app)
      .post('/api/hr/recruitment/applications')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ candidateId: cand2Id, vacancyId: vac1Id });
    expect(app2Res.status).toBe(201);
    const app2Id = app2Res.body.application.id;

    // Converting an unselected candidate is strictly prevented
    const earlyConvertRes = await request(app)
      .post(`/api/hr/recruitment/applications/${app1Id}/convert-to-employee`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ bloodGroup: 'A+' });
    expect(earlyConvertRes.status).toBe(400);

    // 6. Screening
    const screen1Res = await request(app)
      .post(`/api/hr/recruitment/applications/${app1Id}/screen`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        outcome: 'SHORTLISTED',
        screeningScore: 88,
        remarks: 'Strong clinical BHMS background',
      });
    expect(screen1Res.status).toBe(200);
    expect(screen1Res.body.application.currentStage).toBe('SHORTLISTED');

    await request(app)
      .post(`/api/hr/recruitment/applications/${app2Id}/screen`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ outcome: 'SHORTLISTED', screeningScore: 70, remarks: 'Good profile' });

    // 7. Interview Scheduling + Overlap Check + Feedback Authorization
    const iv1Res = await request(app)
      .post('/api/hr/recruitment/interviews')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        applicationId: app1Id,
        interviewRound: 'Clinical Round',
        interviewType: 'IN_PERSON',
        interviewDate: '2026-12-20',
        startTime: '10:00',
        endTime: '11:00',
        location: 'Ranchi Clinic Room 2',
        interviewerEmployeeIds: [panelInterviewer.id],
      });
    expect(iv1Res.status).toBe(201);
    const iv1Id = iv1Res.body.interview.id;

    // Overlapping slot for panelInterviewer must fail unless overrideOverlap + overrideReason is supplied
    const ivOverlapFail = await request(app)
      .post('/api/hr/recruitment/interviews')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        applicationId: app2Id,
        interviewRound: 'Clinical Round',
        interviewType: 'ONLINE',
        interviewDate: '2026-12-20',
        startTime: '10:30',
        endTime: '11:30',
        interviewerEmployeeIds: [panelInterviewer.id],
      });
    expect(ivOverlapFail.status).toBe(409);

    const ivOverlapOverride = await request(app)
      .post('/api/hr/recruitment/interviews')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        applicationId: app2Id,
        interviewRound: 'Clinical Round',
        interviewType: 'ONLINE',
        interviewDate: '2026-12-20',
        startTime: '10:30',
        endTime: '11:30',
        interviewerEmployeeIds: [panelInterviewer.id],
        overrideOverlap: true,
        overrideReason: 'Emergency panel slot approved by Director',
      });
    expect(ivOverlapOverride.status).toBe(201);
    const iv2Id = ivOverlapOverride.body.interview.id;

    // Unassigned employee cannot submit interview feedback
    const unauthFbRes = await request(app)
      .post(`/api/hr/recruitment/interviews/${iv1Id}/feedback`)
      .set('Authorization', `Bearer ${unrelatedEmp.token}`)
      .send({
        communicationScore: 4,
        technicalScore: 4,
        experienceScore: 4,
        suitabilityScore: 4,
        recommendation: 'RECOMMENDED',
      });
    expect(unauthFbRes.status).toBe(403);

    // Assigned interviewer submits feedback
    const fbRes = await request(app)
      .post(`/api/hr/recruitment/interviews/${iv1Id}/feedback`)
      .set('Authorization', `Bearer ${panelInterviewer.token}`)
      .send({
        communicationScore: 5,
        technicalScore: 5,
        experienceScore: 4,
        suitabilityScore: 5,
        scoringScaleMax: 5,
        strengths: 'Deep repertory command',
        recommendation: 'RECOMMENDED',
        remarks: 'Ready for OPD responsibility',
      });
    expect(fbRes.status).toBe(201);
    expect(fbRes.body.feedback.overallScore).toBe(4.75);
    const fbId = fbRes.body.feedback.id;

    // Duplicate feedback blocked; amendment allowed with reason
    const dupFbRes = await request(app)
      .post(`/api/hr/recruitment/interviews/${iv1Id}/feedback`)
      .set('Authorization', `Bearer ${panelInterviewer.token}`)
      .send({
        communicationScore: 5,
        technicalScore: 5,
        experienceScore: 5,
        suitabilityScore: 5,
        recommendation: 'RECOMMENDED',
      });
    expect(dupFbRes.status).toBe(409);

    const amendFbRes = await request(app)
      .patch(`/api/hr/recruitment/interviews/${iv1Id}/feedback/${fbId}`)
      .set('Authorization', `Bearer ${panelInterviewer.token}`)
      .send({ experienceScore: 5, amendmentReason: 'Verified additional 1 year clinic internship' });
    expect(amendFbRes.status).toBe(200);
    expect(amendFbRes.body.feedback.overallScore).toBe(5);

    // Unrelated employee cannot read confidential interview feedback
    const readUnauthFb = await request(app)
      .get(`/api/hr/recruitment/interviews/${iv1Id}/feedback`)
      .set('Authorization', `Bearer ${unrelatedEmp.token}`);
    expect(readUnauthFb.status).toBe(403);

    // Mark interviews completed
    await request(app)
      .patch(`/api/hr/recruitment/interviews/${iv1Id}`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ status: 'COMPLETED' });
    await request(app)
      .patch(`/api/hr/recruitment/interviews/${iv2Id}`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ status: 'COMPLETED' });

    // 8. Candidate Selection + Phase 5 Workflow + Position Limit Enforcement
    const sel1Res = await request(app)
      .post(`/api/hr/recruitment/applications/${app1Id}/select`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        remarks: 'Top clinical score',
        proposedDesignationId: desigId,
        proposedSalary: 42000,
        expectedJoiningDate: '2026-12-28',
        submitForApproval: true,
      });
    expect(sel1Res.status).toBe(200);
    expect(sel1Res.body.pendingApproval).toBe(true);

    const selAppRes = await request(app)
      .post(`/api/approvals/${sel1Res.body.approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${hiringDirector.token}`)
      .send({ remarks: 'Confirmed selection' });
    expect(selAppRes.status).toBe(200);

    // Trying to select a second candidate beyond VAC-0001 openPositions=1 must be rejected!
    const sel2Res = await request(app)
      .post(`/api/hr/recruitment/applications/${app2Id}/select`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        proposedSalary: 40000,
        expectedJoiningDate: '2026-12-29',
        submitForApproval: false,
      });
    expect(sel2Res.status).toBe(409);
    expect(sel2Res.body.error.code).toBe('VACANCY_POSITION_LIMIT_EXCEEDED');

    // 9. Offer Letter Template, Creation, Feature-level Approve RBAC, Workflow Approval, Release PDF & Acceptance
    const tplRes = await request(app)
      .post('/api/hr/recruitment/offer-templates')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        name: 'Doctor Full-Time Standard',
        code: 'DOCTOR_FT',
        employmentType: 'FULL_TIME',
        termsAndConditions: 'Standard clinical ethics, patient confidentiality, and 30-day notice terms.',
        headerNote: 'Welcome to Dr. Rajeev Family Clinic',
      });
    expect(tplRes.status).toBe(201);

    const offerRes = await request(app)
      .post('/api/hr/recruitment/offers')
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        applicationId: app1Id,
        templateId: tplRes.body.template.id,
        proposedJoiningDate: '2026-12-28',
        offerExpiryDate: '2026-12-24',
        probationPeriodMonths: 6,
        basicSalary: 25000,
        hra: 10000,
        allowances: 7000,
        signatoryName: 'Dr. Rajeev Kumar',
        signatoryDesignation: 'Managing Director',
      });
    expect(offerRes.status).toBe(201);
    expect(offerRes.body.offer.offerNumber).toBe('OFR-0001');
    const offerId = offerRes.body.offer.id;

    const offerSubmitRes = await request(app)
      .post(`/api/hr/recruitment/offers/${offerId}/submit`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({});
    expect(offerSubmitRes.status).toBe(200);
    expect(offerSubmitRes.body.approvalRequestId).toBeTruthy();

    // hrLead lacks OFFER_LETTER_MANAGEMENT:APPROVE permission!
    const offerUnauthApprove = await request(app)
      .post(`/api/hr/recruitment/offers/${offerId}/approve`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({});
    expect(offerUnauthApprove.status).toBe(403);

    // Director approves via Phase 5 approval engine
    const offerWfApprove = await request(app)
      .post(`/api/approvals/${offerSubmitRes.body.approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${hiringDirector.token}`)
      .send({ remarks: 'Approved offer package' });
    expect(offerWfApprove.status).toBe(200);

    // Super Admin releases Offer -> generates immutable PDF & sends offer email
    const releaseRes = await request(app)
      .post(`/api/hr/recruitment/offers/${offerId}/release`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body.offer.status).toBe('RELEASED');

    const pdfDownloadRes = await request(app)
      .get(`/api/hr/recruitment/offers/${offerId}/download`)
      .set('Authorization', `Bearer ${hrLead.token}`);
    expect(pdfDownloadRes.status).toBe(200);
    expect(pdfDownloadRes.headers['content-type']).toContain('application/pdf');

    // Candidate accepts offer (with signed acceptance PDF upload)
    const accRes = await request(app)
      .post(`/api/hr/recruitment/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .field('remarks', 'Signed offer received over email')
      .attach('file', resumePdf, { filename: 'signed-offer.pdf', contentType: 'application/pdf' });
    expect(accRes.status).toBe(200);
    expect(accRes.body.offer.status).toBe('ACCEPTED');

    // 10. Candidate-to-Employee Conversion + Duplicate Prevention + Linked Docs + Salary Structure + ID Card
    const emailCountBefore = emailSender.sent.length;
    const convRes = await request(app)
      .post(`/api/hr/recruitment/applications/${app1Id}/convert-to-employee`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({
        bloodGroup: 'B+',
        initializeSalaryStructure: true,
        linkCandidateDocuments: true,
      });
    expect(convRes.status).toBe(201);
    expect(convRes.body.employee.employeeId).toBe('EMP-0005');
    expect(convRes.body.employee.primaryBranch.id).toBe(branchId);
    expect(convRes.body.linkedDocumentsCount).toBe(1);
    expect(convRes.body.idCard.employee.employeeId).toBe('EMP-0005');
    expect(convRes.body.notifications.emailSent).toBe(true);
    expect(emailSender.sent.length).toBe(emailCountBefore + 1);

    // Vacancy should now be FILLED (1/1), and duplicate conversion must return 409!
    const vacAfterRes = await request(app)
      .get(`/api/hr/recruitment/vacancies/${vac1Id}`)
      .set('Authorization', `Bearer ${hrLead.token}`);
    expect(vacAfterRes.body.vacancy.status).toBe('FILLED');
    expect(vacAfterRes.body.vacancy.filledPositions).toBe(1);

    const dupConvRes = await request(app)
      .post(`/api/hr/recruitment/applications/${app1Id}/convert-to-employee`)
      .set('Authorization', `Bearer ${hrLead.token}`)
      .send({ bloodGroup: 'B+' });
    expect(dupConvRes.status).toBe(409);

    // 11. Recruitment Dashboard Stats
    const dashRes = await request(app)
      .get('/api/hr/recruitment/dashboard')
      .set('Authorization', `Bearer ${hrLead.token}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.dashboard.totalJobVacancies).toBe(2);
    expect(dashRes.body.dashboard.joinedCandidates).toBe(1);
    expect(dashRes.body.dashboard.offersAccepted).toBe(1);
    expect(dashRes.body.dashboard.totalCandidates).toBe(2);
  }, 90_000);
});
