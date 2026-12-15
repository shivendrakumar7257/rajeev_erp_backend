-- Phase 6: Recruitment Management (Non-destructive additive migration)

-- CreateEnum
CREATE TYPE "VacancyStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'OPEN', 'ON_HOLD', 'FILLED', 'CLOSED', 'REJECTED', 'CANCELLED');
CREATE TYPE "EmploymentType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'CONSULTANT', 'INTERN');
CREATE TYPE "ApplicationStage" AS ENUM ('APPLIED', 'SCREENING', 'SHORTLISTED', 'INTERVIEW_SCHEDULED', 'INTERVIEW_IN_PROGRESS', 'INTERVIEW_COMPLETED', 'SELECTED', 'OFFER_PENDING_APPROVAL', 'OFFER_RELEASED', 'OFFER_ACCEPTED', 'OFFER_DECLINED', 'JOINING_PENDING', 'JOINED', 'REJECTED', 'WITHDRAWN', 'ON_HOLD');
CREATE TYPE "InterviewType" AS ENUM ('TELEPHONIC', 'ONLINE', 'IN_PERSON');
CREATE TYPE "InterviewStatus" AS ENUM ('SCHEDULED', 'RESCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW');
CREATE TYPE "InterviewRecommendation" AS ENUM ('RECOMMENDED', 'NOT_RECOMMENDED', 'FURTHER_ROUND_REQUIRED', 'ON_HOLD');
CREATE TYPE "OfferStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'RELEASED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'WITHDRAWN');
CREATE TYPE "CandidateDocumentType" AS ENUM ('RESUME', 'EDUCATIONAL_CERTIFICATE', 'EXPERIENCE_CERTIFICATE', 'INTERVIEW_DOCUMENT', 'SUPPORTING_DOCUMENT', 'OFFER_LETTER', 'OFFER_ACCEPTANCE_DOCUMENT');

-- CreateTable: sequence generators
CREATE TABLE "vacancy_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "vacancy_sequences_pkey" PRIMARY KEY ("company_id")
);

CREATE TABLE "candidate_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "candidate_sequences_pkey" PRIMARY KEY ("company_id")
);

CREATE TABLE "application_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "application_sequences_pkey" PRIMARY KEY ("company_id")
);

CREATE TABLE "offer_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "offer_sequences_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable: job_vacancies
CREATE TABLE "job_vacancies" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "vacancy_code" TEXT NOT NULL,
    "job_title" TEXT NOT NULL,
    "designation_id" UUID,
    "designation_title" TEXT NOT NULL,
    "department_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "open_positions" INTEGER NOT NULL,
    "filled_positions" INTEGER NOT NULL DEFAULT 0,
    "employment_type" "EmploymentType" NOT NULL DEFAULT 'FULL_TIME',
    "min_qualification" TEXT NOT NULL,
    "required_experience" DECIMAL(5,2) NOT NULL,
    "required_skills" JSONB NOT NULL,
    "job_description" TEXT NOT NULL,
    "responsibilities" TEXT NOT NULL,
    "min_salary" DECIMAL(12,2),
    "max_salary" DECIMAL(12,2),
    "application_deadline" DATE,
    "expected_joining_date" DATE,
    "hiring_manager_id" UUID,
    "recruitment_owner_id" UUID,
    "status" "VacancyStatus" NOT NULL DEFAULT 'DRAFT',
    "approved_by_id" UUID,
    "approved_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "job_vacancies_pkey" PRIMARY KEY ("id")
);

-- CreateTable: vacancy_history
CREATE TABLE "vacancy_history" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "vacancy_id" UUID NOT NULL,
    "previous_status" "VacancyStatus",
    "new_status" "VacancyStatus" NOT NULL,
    "action" TEXT NOT NULL,
    "remarks" TEXT,
    "metadata" JSONB,
    "actor_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vacancy_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: candidate_sources
CREATE TABLE "candidate_sources" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "candidate_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable: candidates
CREATE TABLE "candidates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "candidate_code" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "mobile_number" TEXT NOT NULL,
    "alternate_contact_number" TEXT,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "qualification" TEXT,
    "specialization" TEXT,
    "total_experience_years" DECIMAL(5,2),
    "current_company" TEXT,
    "current_designation" TEXT,
    "current_salary" DECIMAL(12,2),
    "expected_salary" DECIMAL(12,2),
    "notice_period_days" INTEGER,
    "skills" JSONB,
    "resume_key" TEXT,
    "resume_driver" "StorageDriver",
    "source_id" UUID,
    "source_name" TEXT,
    "consent_given" BOOLEAN NOT NULL DEFAULT true,
    "consent_recorded_at" TIMESTAMP(3),
    "retention_until" DATE,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,
    "duplicate_flagged" BOOLEAN NOT NULL DEFAULT false,
    "duplicate_review_notes" TEXT,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "candidates_pkey" PRIMARY KEY ("id")
);

-- CreateTable: candidate_documents
CREATE TABLE "candidate_documents" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "document_type" "CandidateDocumentType" NOT NULL,
    "document_name" TEXT NOT NULL,
    "original_file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "storage_driver" "StorageDriver" NOT NULL DEFAULT 'LOCAL',
    "is_confidential" BOOLEAN NOT NULL DEFAULT false,
    "retention_until" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "uploaded_by_id" UUID,
    "uploaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "candidate_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: job_applications
CREATE TABLE "job_applications" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "application_code" TEXT NOT NULL,
    "candidate_id" UUID NOT NULL,
    "vacancy_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "application_date" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source_id" UUID,
    "source_name" TEXT,
    "assigned_recruiter_id" UUID,
    "current_stage" "ApplicationStage" NOT NULL DEFAULT 'APPLIED',
    "screening_score" INTEGER,
    "screening_criteria" JSONB,
    "screening_remarks" TEXT,
    "screened_by_id" UUID,
    "screened_at" TIMESTAMP(3),
    "selection_remarks" TEXT,
    "selected_by_id" UUID,
    "selected_at" TIMESTAMP(3),
    "selection_approved_by_id" UUID,
    "selection_approved_at" TIMESTAMP(3),
    "proposed_designation_id" UUID,
    "proposed_designation_title" TEXT,
    "proposed_branch_id" UUID,
    "proposed_department_id" UUID,
    "proposed_salary" DECIMAL(12,2),
    "expected_joining_date" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "job_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable: application_stage_history
CREATE TABLE "application_stage_history" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "from_stage" "ApplicationStage",
    "to_stage" "ApplicationStage" NOT NULL,
    "remarks" TEXT,
    "metadata" JSONB,
    "changed_by_id" UUID,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "application_stage_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: interviews
CREATE TABLE "interviews" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "vacancy_id" UUID NOT NULL,
    "interview_round" TEXT NOT NULL,
    "interview_type" "InterviewType" NOT NULL,
    "interview_date" DATE NOT NULL,
    "start_time" TEXT NOT NULL,
    "end_time" TEXT NOT NULL,
    "location" TEXT,
    "meeting_link" TEXT,
    "instructions" TEXT,
    "status" "InterviewStatus" NOT NULL DEFAULT 'SCHEDULED',
    "override_reason" TEXT,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "interviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable: interview_assignments
CREATE TABLE "interview_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "interview_id" UUID NOT NULL,
    "interviewer_employee_id" UUID NOT NULL,
    "is_lead" BOOLEAN NOT NULL DEFAULT false,
    "assigned_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "interview_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: interview_feedback
CREATE TABLE "interview_feedback" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "interview_id" UUID NOT NULL,
    "interviewer_employee_id" UUID NOT NULL,
    "communication_score" INTEGER NOT NULL,
    "technical_score" INTEGER NOT NULL,
    "experience_score" INTEGER NOT NULL,
    "suitability_score" INTEGER NOT NULL,
    "overall_score" DECIMAL(5,2) NOT NULL,
    "scoring_scale_max" INTEGER NOT NULL DEFAULT 5,
    "custom_criteria_scores" JSONB,
    "strengths" TEXT,
    "areas_of_concern" TEXT,
    "recommendation" "InterviewRecommendation" NOT NULL,
    "remarks" TEXT,
    "is_confidential" BOOLEAN NOT NULL DEFAULT true,
    "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "interview_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable: interview_feedback_history
CREATE TABLE "interview_feedback_history" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "feedback_id" UUID NOT NULL,
    "previous_values" JSONB NOT NULL,
    "new_values" JSONB NOT NULL,
    "amendment_reason" TEXT NOT NULL,
    "amended_by_id" UUID NOT NULL,
    "amended_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "interview_feedback_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: offer_templates
CREATE TABLE "offer_templates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "employment_type" "EmploymentType",
    "terms_and_conditions" TEXT NOT NULL,
    "header_note" TEXT,
    "footer_note" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "offer_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable: recruitment_offers
CREATE TABLE "recruitment_offers" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "offer_number" TEXT NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "vacancy_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "designation_id" UUID,
    "designation_title" TEXT NOT NULL,
    "employment_type" "EmploymentType" NOT NULL DEFAULT 'FULL_TIME',
    "template_id" UUID,
    "proposed_joining_date" DATE NOT NULL,
    "offer_expiry_date" DATE NOT NULL,
    "probation_period_months" INTEGER NOT NULL DEFAULT 6,
    "basic_salary" DECIMAL(12,2) NOT NULL,
    "hra" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "allowances" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "gross_salary" DECIMAL(12,2) NOT NULL,
    "proposed_ctc" DECIMAL(12,2) NOT NULL,
    "terms_and_conditions" TEXT NOT NULL,
    "signatory_name" TEXT NOT NULL,
    "signatory_designation" TEXT NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'DRAFT',
    "pdf_storage_key" TEXT,
    "pdf_storage_driver" "StorageDriver",
    "approved_by_id" UUID,
    "approved_at" TIMESTAMP(3),
    "released_at" TIMESTAMP(3),
    "responded_at" TIMESTAMP(3),
    "response_remarks" TEXT,
    "acceptance_doc_key" TEXT,
    "acceptance_doc_driver" "StorageDriver",
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "recruitment_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable: offer_versions
CREATE TABLE "offer_versions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "offer_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "snapshot_payload" JSONB NOT NULL,
    "pdf_storage_key" TEXT NOT NULL,
    "pdf_storage_driver" "StorageDriver" NOT NULL DEFAULT 'LOCAL',
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "offer_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: candidate_employee_links
CREATE TABLE "candidate_employee_links" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "application_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "converted_by_id" UUID NOT NULL,
    "converted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "candidate_employee_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "job_vacancies_company_id_vacancy_code_key" ON "job_vacancies"("company_id", "vacancy_code");
CREATE INDEX "job_vacancies_company_id_status_branch_id_department_id_idx" ON "job_vacancies"("company_id", "status", "branch_id", "department_id");
CREATE INDEX "vacancy_history_vacancy_id_created_at_idx" ON "vacancy_history"("vacancy_id", "created_at");

CREATE UNIQUE INDEX "candidate_sources_company_id_code_key" ON "candidate_sources"("company_id", "code");
CREATE INDEX "candidate_sources_company_id_is_active_idx" ON "candidate_sources"("company_id", "is_active");

CREATE UNIQUE INDEX "candidates_company_id_candidate_code_key" ON "candidates"("company_id", "candidate_code");
CREATE INDEX "candidates_company_id_email_idx" ON "candidates"("company_id", "email");
CREATE INDEX "candidates_company_id_mobile_number_idx" ON "candidates"("company_id", "mobile_number");
CREATE INDEX "candidates_company_id_is_archived_idx" ON "candidates"("company_id", "is_archived");

CREATE INDEX "candidate_documents_candidate_id_document_type_is_active_idx" ON "candidate_documents"("candidate_id", "document_type", "is_active");

CREATE UNIQUE INDEX "job_applications_company_id_application_code_key" ON "job_applications"("company_id", "application_code");
CREATE INDEX "job_applications_company_id_vacancy_id_current_stage_idx" ON "job_applications"("company_id", "vacancy_id", "current_stage");
CREATE INDEX "job_applications_company_id_candidate_id_vacancy_id_is_acti_idx" ON "job_applications"("company_id", "candidate_id", "vacancy_id", "is_active");
CREATE INDEX "job_applications_company_id_branch_id_department_id_idx" ON "job_applications"("company_id", "branch_id", "department_id");
CREATE UNIQUE INDEX "job_applications_unique_active_candidate_vacancy_idx" ON "job_applications"("candidate_id", "vacancy_id") WHERE "is_active" = true AND "current_stage" NOT IN ('REJECTED', 'WITHDRAWN', 'OFFER_DECLINED');

CREATE INDEX "application_stage_history_application_id_changed_at_idx" ON "application_stage_history"("application_id", "changed_at");
CREATE INDEX "interviews_company_id_interview_date_status_idx" ON "interviews"("company_id", "interview_date", "status");
CREATE INDEX "interviews_application_id_interview_date_idx" ON "interviews"("application_id", "interview_date");

CREATE UNIQUE INDEX "interview_assignments_interview_id_interviewer_employee_id_key" ON "interview_assignments"("interview_id", "interviewer_employee_id");
CREATE INDEX "interview_assignments_interviewer_employee_id_idx" ON "interview_assignments"("interviewer_employee_id");

CREATE UNIQUE INDEX "interview_feedback_interview_id_interviewer_employee_id_key" ON "interview_feedback"("interview_id", "interviewer_employee_id");
CREATE INDEX "interview_feedback_company_id_interview_id_idx" ON "interview_feedback"("company_id", "interview_id");
CREATE INDEX "interview_feedback_history_feedback_id_amended_at_idx" ON "interview_feedback_history"("feedback_id", "amended_at");

CREATE UNIQUE INDEX "offer_templates_company_id_code_key" ON "offer_templates"("company_id", "code");
CREATE INDEX "offer_templates_company_id_is_active_idx" ON "offer_templates"("company_id", "is_active");

CREATE UNIQUE INDEX "recruitment_offers_company_id_offer_number_key" ON "recruitment_offers"("company_id", "offer_number");
CREATE INDEX "recruitment_offers_company_id_application_id_status_idx" ON "recruitment_offers"("company_id", "application_id", "status");
CREATE INDEX "recruitment_offers_company_id_candidate_id_idx" ON "recruitment_offers"("company_id", "candidate_id");

CREATE UNIQUE INDEX "offer_versions_offer_id_version_number_key" ON "offer_versions"("offer_id", "version_number");

CREATE UNIQUE INDEX "candidate_employee_links_application_id_key" ON "candidate_employee_links"("application_id");
CREATE UNIQUE INDEX "candidate_employee_links_employee_id_key" ON "candidate_employee_links"("employee_id");
CREATE INDEX "candidate_employee_links_company_id_candidate_id_idx" ON "candidate_employee_links"("company_id", "candidate_id");

-- AddForeignKey
ALTER TABLE "vacancy_sequences" ADD CONSTRAINT "vacancy_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "candidate_sequences" ADD CONSTRAINT "candidate_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "application_sequences" ADD CONSTRAINT "application_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "offer_sequences" ADD CONSTRAINT "offer_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_designation_id_fkey" FOREIGN KEY ("designation_id") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_hiring_manager_id_fkey" FOREIGN KEY ("hiring_manager_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_recruitment_owner_id_fkey" FOREIGN KEY ("recruitment_owner_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_vacancies" ADD CONSTRAINT "job_vacancies_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "vacancy_history" ADD CONSTRAINT "vacancy_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vacancy_history" ADD CONSTRAINT "vacancy_history_vacancy_id_fkey" FOREIGN KEY ("vacancy_id") REFERENCES "job_vacancies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vacancy_history" ADD CONSTRAINT "vacancy_history_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "candidate_sources" ADD CONSTRAINT "candidate_sources_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "candidates" ADD CONSTRAINT "candidates_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidates" ADD CONSTRAINT "candidates_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "candidate_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "candidates" ADD CONSTRAINT "candidates_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "candidates" ADD CONSTRAINT "candidates_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "candidate_documents" ADD CONSTRAINT "candidate_documents_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidate_documents" ADD CONSTRAINT "candidate_documents_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "candidate_documents" ADD CONSTRAINT "candidate_documents_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_vacancy_id_fkey" FOREIGN KEY ("vacancy_id") REFERENCES "job_vacancies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "candidate_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_assigned_recruiter_id_fkey" FOREIGN KEY ("assigned_recruiter_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_screened_by_id_fkey" FOREIGN KEY ("screened_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_selected_by_id_fkey" FOREIGN KEY ("selected_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_selection_approved_by_id_fkey" FOREIGN KEY ("selection_approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_proposed_designation_id_fkey" FOREIGN KEY ("proposed_designation_id") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_proposed_branch_id_fkey" FOREIGN KEY ("proposed_branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_proposed_department_id_fkey" FOREIGN KEY ("proposed_department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "application_stage_history" ADD CONSTRAINT "application_stage_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "application_stage_history" ADD CONSTRAINT "application_stage_history_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "job_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "application_stage_history" ADD CONSTRAINT "application_stage_history_changed_by_id_fkey" FOREIGN KEY ("changed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "interviews" ADD CONSTRAINT "interviews_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "job_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_vacancy_id_fkey" FOREIGN KEY ("vacancy_id") REFERENCES "job_vacancies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "interview_assignments" ADD CONSTRAINT "interview_assignments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interview_assignments" ADD CONSTRAINT "interview_assignments_interview_id_fkey" FOREIGN KEY ("interview_id") REFERENCES "interviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "interview_assignments" ADD CONSTRAINT "interview_assignments_interviewer_employee_id_fkey" FOREIGN KEY ("interviewer_employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "interview_feedback" ADD CONSTRAINT "interview_feedback_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interview_feedback" ADD CONSTRAINT "interview_feedback_interview_id_fkey" FOREIGN KEY ("interview_id") REFERENCES "interviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "interview_feedback" ADD CONSTRAINT "interview_feedback_interviewer_employee_id_fkey" FOREIGN KEY ("interviewer_employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "interview_feedback_history" ADD CONSTRAINT "interview_feedback_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "interview_feedback_history" ADD CONSTRAINT "interview_feedback_history_feedback_id_fkey" FOREIGN KEY ("feedback_id") REFERENCES "interview_feedback"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "interview_feedback_history" ADD CONSTRAINT "interview_feedback_history_amended_by_id_fkey" FOREIGN KEY ("amended_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "offer_templates" ADD CONSTRAINT "offer_templates_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "offer_templates" ADD CONSTRAINT "offer_templates_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "offer_templates" ADD CONSTRAINT "offer_templates_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "job_applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_vacancy_id_fkey" FOREIGN KEY ("vacancy_id") REFERENCES "job_vacancies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_designation_id_fkey" FOREIGN KEY ("designation_id") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "offer_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "offer_versions" ADD CONSTRAINT "offer_versions_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "offer_versions" ADD CONSTRAINT "offer_versions_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "recruitment_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "offer_versions" ADD CONSTRAINT "offer_versions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "candidate_employee_links" ADD CONSTRAINT "candidate_employee_links_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidate_employee_links" ADD CONSTRAINT "candidate_employee_links_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidate_employee_links" ADD CONSTRAINT "candidate_employee_links_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "job_applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidate_employee_links" ADD CONSTRAINT "candidate_employee_links_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "candidate_employee_links" ADD CONSTRAINT "candidate_employee_links_converted_by_id_fkey" FOREIGN KEY ("converted_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed Phase 6 HR_RECRUITMENT module and features for existing companies
INSERT INTO "modules" ("id", "company_id", "code", "name", "description", "is_active", "created_at", "updated_at")
SELECT
    md5(c."id"::text || ':HR_RECRUITMENT')::uuid,
    c."id",
    'HR_RECRUITMENT',
    'Recruitment Management',
    'Manage job vacancies, candidate profiles, applications, screening, interviews, offers, and employee conversion',
    true,
    NOW(),
    NOW()
FROM "companies" c
ON CONFLICT ("company_id", "code") DO NOTHING;
