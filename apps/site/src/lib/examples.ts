import {
  KNOWN_LANGUAGE_SQL,
  LANGUAGE_CODE_SQL,
  UNKNOWN_LANGUAGE,
} from "@docx-corpus/shared/language";
import {
  type DocumentType,
  isDocumentType,
  isTopic,
  type Topic,
} from "@docx-corpus/shared/taxonomy";

export interface FilenameMatch {
  include: readonly string[];
  exclude?: readonly string[];
  types?: readonly DocumentType[];
}

export interface ExampleType {
  slug: string;
  name: string;
  plural: string;
  aliases: readonly string[];
  summary: string;
  match: FilenameMatch;
  related: readonly string[];
}

export const MIN_EXAMPLES = 100;
export const SAMPLE_SIZE = 20;
export const CSV_ROW_LIMIT = 1000;
export const MIN_SAMPLE_WORDS = 50;

const LEGISLATION = ["act", "acts", "compare", "regulation*", "ordinance", "bill"];

export const EXAMPLE_TYPES: readonly ExampleType[] = [
  {
    slug: "authorization-letter",
    name: "Authorization letter",
    plural: "authorization letters and forms",
    aliases: [
      "authorisation letter",
      "letter of authority",
      "permission letter",
      "authorization form",
    ],
    summary:
      "An authorization letter or form gives a named person or organization permission to act, collect, publish or decide on the signer's behalf.",
    match: {
      include: [
        "authorization letter",
        "authorisation letter",
        "letter of authorization",
        "letter of authorisation",
        "letter of authority",
        "authority letter",
        "authorization",
        "authorisation",
        "permission letter",
        "letter of permission",
        "permission form",
        "permission slip*",
        "autorización",
        "autorizacion",
        "autorisation",
        "autorizzazione",
        "autorização",
        "autorizacao",
        "machtiging",
      ],
      exclude: ["vollmacht", "power of attorney", "code", ...LEGISLATION],
    },
    related: ["consent-form", "letter", "affidavit", "application-form"],
  },
  {
    slug: "meeting-minutes",
    name: "Meeting minutes",
    plural: "meeting minutes",
    aliases: ["minutes of meeting", "MoM", "board minutes", "meeting notes"],
    summary:
      "Meeting minutes are the written record of a meeting: who attended, what was discussed, what was decided and who will act next.",
    match: {
      include: [
        "minutes",
        "minute book",
        "meeting notes",
        "notes of meeting",
        "mom",
        "protokoll",
        "protokolle",
        "*sitzungsprotokoll*",
        "*besprechungsprotokoll",
        "ergebnisprotokoll",
        "acta",
        "actas",
        "ata",
        "notulen",
        "verbale",
        "procès verbal",
        "proces verbal",
        "compte rendu",
        "referat",
        "pöytäkirja",
        "zápis*",
        "zapis*",
        "protokół",
        "protokol",
        "protocollo",
      ],
      exclude: ["protokoll der übergabe"],
    },
    related: ["meeting-agenda", "resolution", "report", "memo"],
  },
  {
    slug: "contract",
    name: "Contract",
    plural: "contracts and agreements",
    aliases: [
      "agreement",
      "contract agreement",
      "contract between two parties",
      "business contract",
    ],
    summary:
      "A contract is a written agreement between two or more parties that sets out what each one must do and the terms that bind them.",
    match: {
      include: [
        "contract",
        "contracts",
        "agreement",
        "agreements",
        "*vertrag",
        "*vereinbarung",
        "contrat",
        "contrato",
        "contratto",
        "convenio",
        "overeenkomst",
        "umowa",
        "smlouva",
        "avtal",
        "sopimus",
        "sözleşme",
      ],
      exclude: LEGISLATION,
      types: ["legal"],
    },
    related: ["terms-and-conditions", "request-for-proposal", "proposal", "affidavit"],
  },
  {
    slug: "proposal",
    name: "Proposal",
    plural: "proposals",
    aliases: ["project proposal", "business proposal", "service proposal", "bid proposal"],
    summary:
      "A proposal describes work someone offers to do, with its scope, approach, timeline and cost, so the reader can approve or fund it.",
    match: {
      include: [
        "proposal",
        "proposals",
        "propuesta",
        "propuestas",
        "proposta",
        "projektvorschlag",
        "projektskizze",
        "voorstel",
        "projectvoorstel",
      ],
      exclude: [
        "request for proposal*",
        "rfp",
        "research proposal*",
        "call for proposal*",
        "grant proposal*",
        "thesis proposal",
        "dissertation proposal",
      ],
    },
    related: ["grant-proposal", "request-for-proposal", "progress-report", "case-study"],
  },
  {
    slug: "meeting-agenda",
    name: "Meeting agenda",
    plural: "meeting agendas",
    aliases: ["agenda", "agenda for meeting", "notice of meeting", "board meeting agenda"],
    summary:
      "A meeting agenda lists the items a meeting will cover, in order, often with times, presenters and the decisions to be made.",
    match: {
      include: [
        "agenda",
        "agendas",
        "*tagesordnung",
        "ordre du jour",
        "orden del día",
        "orden del dia",
        "ordine del giorno",
        "dagorde",
        "dagordning",
        "notice of meeting",
        "meeting notice",
      ],
      exclude: ["minutes", "agenda item", "item", "staff report", "attachment", "appendix"],
    },
    related: ["meeting-minutes", "invitation-letter", "resolution", "memo"],
  },
  {
    slug: "letter",
    name: "Letter",
    plural: "letters",
    aliases: ["formal letter", "official letter", "business letter", "letter to parents"],
    summary:
      "A formal letter is addressed correspondence from a person or organization, such as a notice to parents, a request to an official or an open letter.",
    match: {
      include: [
        "letter",
        "letters",
        "lettre",
        "carta",
        "lettera",
        "brief",
        "*schreiben",
        "brev",
        "pismo",
        "dopis",
      ],
      exclude: [
        "newsletter*",
        "cover letter",
        "letter of intent",
        "letter of recommendation",
        "recommendation",
        "resignation",
        "authorization",
        "authorisation",
        "invitation",
        "letterhead*",
      ],
      types: ["correspondence"],
    },
    related: ["memo", "invitation-letter", "authorization-letter", "press-release"],
  },
  {
    slug: "report",
    name: "Report",
    plural: "reports",
    aliases: ["business report", "activity report", "narrative report", "management report"],
    summary:
      "A report presents findings, results or activity for a period or project, usually with a summary, supporting detail and recommendations.",
    match: {
      include: [
        "report",
        "reports",
        "rapport",
        "rapporto",
        "*bericht",
        "berichte",
        "informe",
        "relatório",
        "relatorio",
        "relazione",
        "verslag",
        "raport",
        "sprawozdanie",
        "rapor",
        "zpráva",
      ],
      types: ["reports"],
    },
    related: ["progress-report", "annual-report", "case-study", "fact-sheet"],
  },
  {
    slug: "memo",
    name: "Memo",
    plural: "memos",
    aliases: ["memorandum", "internal memo", "memo to staff", "memorandum for record"],
    summary:
      "A memo is a short internal message, usually headed To, From, Date and Subject, that informs staff of a decision, change or request.",
    match: {
      include: [
        "memo",
        "memos",
        "memorandum",
        "memoranda",
        "memorando",
        "aktennotiz",
        "aktenvermerk",
        "note de service",
        "nota interna",
        "notitie",
      ],
      exclude: [
        "memorandum of understanding",
        "memorandum of agreement",
        "memorandum of association",
        "memorandum of cooperation",
        "mou",
        "moa",
        "memorandum o*",
        "exemplar",
        "marking*",
        "nsc",
        "nss",
        "grade",
        "gr",
        "p1",
        "p2",
        "p3",
      ],
    },
    related: ["letter", "meeting-minutes", "policy", "report"],
  },
  {
    slug: "standard-operating-procedure",
    name: "Standard operating procedure",
    plural: "standard operating procedures",
    aliases: ["SOP", "operating procedure", "procedure document", "work instruction"],
    summary:
      "A standard operating procedure (SOP) sets out step by step how a routine task is done, so that everyone does it the same, safe way.",
    match: {
      include: [
        "standard operating procedure*",
        "sop",
        "sops",
        "operating procedure*",
        "procedure",
        "procedures",
        "*verfahrensanweisung",
        "*arbeitsanweisung",
        "mode opératoire",
        "procedimiento operativo*",
        "procedimento operacional*",
      ],
      exclude: [
        "annex*",
        "anexo",
        "annexe",
        "application",
        "registration",
        "qualification",
        "rules",
        ...LEGISLATION,
      ],
    },
    related: ["policy", "manual", "checklist", "handbook"],
  },
  {
    slug: "terms-and-conditions",
    name: "Terms and conditions",
    plural: "terms and conditions",
    aliases: ["terms of service", "terms of use", "T&Cs", "general terms"],
    summary:
      "Terms and conditions are the rules a provider sets for using a service, entering a promotion or buying a product, which the customer accepts.",
    match: {
      include: [
        "terms of service",
        "terms of use",
        "terms and conditions",
        "terms conditions",
        "terms of business",
        "terms of sale",
        "conditions of use",
        "conditions of sale",
        "general conditions",
        "general terms",
        "agb",
        "*geschäftsbedingungen",
        "nutzungsbedingungen",
        "conditions générales*",
        "conditions generales*",
        "términos y condiciones",
        "terminos y condiciones",
        "condiciones generales",
        "condizioni generali",
        "algemene voorwaarden",
        "cgv",
        "cgu",
      ],
      types: ["legal", "policies"],
    },
    related: ["contract", "policy", "consent-form", "membership-form"],
  },
  {
    slug: "job-application",
    name: "Job application form",
    plural: "job application forms",
    aliases: ["job application", "employment application", "application for employment"],
    summary:
      "A job application form collects a candidate's contact details, work history, qualifications and references in the order an employer wants them.",
    match: {
      include: [
        "job application*",
        "employment application*",
        "application for employment",
        "job applicant*",
        "bewerbungsbogen",
        "bewerbungsformular",
        "personalfragebogen",
        "solicitud de empleo",
      ],
    },
    related: ["job-description", "application-form", "volunteer-form", "evaluation-form"],
  },
  {
    slug: "request-for-proposal",
    name: "Request for proposal",
    plural: "requests for proposal and tender documents",
    aliases: ["RFP", "request for quotation", "invitation to bid", "tender document"],
    summary:
      "A request for proposal (RFP) invites suppliers to bid for a contract, describing the work, how bids are evaluated and when they are due.",
    match: {
      include: [
        "request for proposal*",
        "rfp",
        "rfps",
        "rfq",
        "request for quotation*",
        "request for tender*",
        "invitation to tender",
        "invitation to bid",
        "tender",
        "tenders",
        "tender document*",
        "bid document*",
        "bid form",
        "bidding document*",
        "ausschreibung*",
        "appel d offres",
        "licitación",
        "licitacion",
        "bando di gara",
        "aanbesteding*",
      ],
    },
    related: ["proposal", "contract", "grant-proposal", "terms-and-conditions"],
  },
  {
    slug: "affidavit",
    name: "Affidavit",
    plural: "affidavits",
    aliases: ["sworn statement", "statutory declaration", "affidavit of service"],
    summary:
      "An affidavit is a written statement of facts that its author swears or affirms to be true, usually before a notary or commissioner.",
    match: {
      include: [
        "affidavit*",
        "sworn statement",
        "statutory declaration",
        "eidesstattliche*",
        "declaración jurada",
        "declaracion jurada",
        "attestation sur l honneur",
        "dichiarazione sostitutiva*",
        "beëdigde verklaring",
      ],
      exclude: LEGISLATION,
    },
    related: ["contract", "authorization-letter", "certificate", "consent-form"],
  },
  {
    slug: "progress-report",
    name: "Progress report",
    plural: "progress and project reports",
    aliases: ["project report", "status report", "project progress report"],
    summary:
      "A progress report tells a sponsor or manager how a project stands against its plan: work done, spending, problems and next steps.",
    match: {
      include: [
        "project report*",
        "progress report*",
        "status report*",
        "projektbericht",
        "zwischenbericht",
        "*sachbericht",
        "verwendungsnachweis",
        "rapport d avancement",
        "rapport de projet",
        "informe de avance",
        "informe de progreso",
        "informe de proyecto",
        "relazione di progetto",
        "voortgangsrapport*",
      ],
    },
    related: ["report", "annual-report", "action-plan", "grant-proposal"],
  },
  {
    slug: "cover-page",
    name: "Cover page",
    plural: "cover pages and cover sheets",
    aliases: ["cover sheet", "title page", "assignment cover page"],
    summary:
      "A cover page is the first page of a submission, such as an assignment, grant or bid, carrying its title, author and reference details.",
    match: {
      include: [
        "cover page",
        "cover sheet",
        "title page",
        "front page",
        "frontpage",
        "coversheet",
        "titelblatt",
        "deckblatt",
        "page de garde",
        "portada",
        "frontespizio",
        "voorblad",
      ],
      exclude: ["fax"],
    },
    related: ["abstract", "report", "grant-proposal", "case-study"],
  },
  {
    slug: "certificate",
    name: "Certificate",
    plural: "certificates",
    aliases: ["certificate of completion", "certificate of appreciation", "attendance certificate"],
    summary:
      "A certificate formally confirms a fact about a person or thing, such as completing a course, attending an event or meeting a standard.",
    match: {
      include: [
        "certificate*",
        "certificat",
        "certificado",
        "certificato",
        "zertifikat",
        "*bescheinigung",
        "*urkunde",
        "attestation",
        "zaświadczenie",
        "certifikát",
        "osvědčení",
      ],
    },
    related: ["affidavit", "nomination-form", "registration-form", "letter"],
  },
  {
    slug: "consent-form",
    name: "Consent form",
    plural: "consent forms",
    aliases: ["consent letter", "informed consent form", "parental consent form"],
    summary:
      "A consent form records that a person agreed, after being informed, to something such as research participation, treatment or use of their data or image.",
    match: {
      include: [
        "consent*",
        "*einwilligung*",
        "einverständnis*",
        "*einverständniserklärung",
        "consentement",
        "consentimiento",
        "consenso",
        "toestemming*",
        "zgoda",
        "souhlas",
      ],
    },
    related: ["authorization-letter", "registration-form", "referral-form", "survey"],
  },
  {
    slug: "evaluation-form",
    name: "Evaluation form",
    plural: "evaluation forms",
    aliases: [
      "employee evaluation",
      "performance appraisal",
      "training evaluation",
      "event evaluation",
    ],
    summary:
      "An evaluation form rates a person, course, event or bid against set criteria, usually with scores and space for comments.",
    match: {
      include: [
        "*evaluation",
        "evaluations",
        "evaluation form*",
        "appraisal*",
        "evaluierung",
        "évaluation",
        "evaluación",
        "evaluacion",
        "valutazione",
        "beoordeling*",
        "bewertungsbogen",
      ],
    },
    related: ["survey", "checklist", "job-description", "nomination-form"],
  },
  {
    slug: "manual",
    name: "Manual",
    plural: "manuals and user guides",
    aliases: ["training manual", "user manual", "operations manual", "user guide"],
    summary:
      "A manual explains how to use a product, run a system or do a job, organized as reference sections and step-by-step instructions.",
    match: {
      include: [
        "manual",
        "manuals",
        "user guide",
        "*handbuch",
        "manuel",
        "manuale",
        "handleiding",
        "*anleitung",
      ],
      exclude: ["handbook", "manual handling"],
    },
    related: ["handbook", "standard-operating-procedure", "policy", "checklist"],
  },
  {
    slug: "policy",
    name: "Policy",
    plural: "policies",
    aliases: ["company policy", "policy and procedure", "workplace policy"],
    summary:
      "A policy states an organization's rules and commitments on a subject, such as safeguarding, privacy or conduct, and who is responsible for them.",
    match: {
      include: [
        "policy",
        "policies",
        "*richtlinie",
        "politique",
        "política",
        "politica",
        "beleid",
        "polityka",
      ],
      types: ["policies"],
    },
    related: ["standard-operating-procedure", "handbook", "complaint-form", "terms-and-conditions"],
  },
  {
    slug: "registration-form",
    name: "Registration form",
    plural: "registration forms",
    aliases: ["event registration form", "course registration form", "vendor registration form"],
    summary:
      "A registration form signs a person or organization up for an event, course, program or service and collects the details the organizer needs.",
    match: {
      include: [
        "registration*",
        "*anmeldung",
        "anmeldeformular",
        "inscription",
        "inscripción",
        "inscripcion",
        "iscrizione",
        "inschrijving*",
        "zgłoszenie",
        "přihláška",
      ],
      exclude: LEGISLATION,
    },
    related: ["application-form", "membership-form", "consent-form", "volunteer-form"],
  },
  {
    slug: "job-description",
    name: "Job description",
    plural: "job descriptions",
    aliases: ["position description", "job profile", "person specification"],
    summary:
      "A job description sets out a role's purpose, duties, reporting line and the skills and experience the holder needs.",
    match: {
      include: [
        "job description*",
        "position description*",
        "role description*",
        "job profile",
        "person specification",
        "stellenbeschreibung*",
        "fiche de poste",
        "descripción del puesto",
        "descripcion del puesto",
        "profilo professionale",
        "functieomschrijving",
      ],
    },
    related: ["job-application", "evaluation-form", "volunteer-form", "handbook"],
  },
  {
    slug: "volunteer-form",
    name: "Volunteer form",
    plural: "volunteer forms",
    aliases: ["volunteer application", "volunteer agreement", "volunteer sign-up sheet"],
    summary:
      "Volunteer forms sign people up to help an organization and record their availability, checks and the agreement they make.",
    match: {
      include: [
        "volunteer*",
        "ehrenamt*",
        "bénévole",
        "benevole",
        "voluntario*",
        "volontario",
        "vrijwilliger*",
      ],
      types: ["forms", "legal"],
    },
    related: ["application-form", "registration-form", "membership-form", "job-application"],
  },
  {
    slug: "resolution",
    name: "Resolution",
    plural: "resolutions",
    aliases: ["board resolution", "council resolution", "corporate resolution"],
    summary:
      "A resolution is the formal written decision of a board, council or meeting, stating what was resolved and on what authority.",
    match: {
      include: [
        "resolution",
        "resolutions",
        "board resolution*",
        "*beschluss",
        "beschlussvorlage",
        "résolution",
        "resolución",
        "resolucion",
        "delibera*",
        "besluit",
      ],
    },
    related: ["meeting-minutes", "meeting-agenda", "policy", "memo"],
  },
  {
    slug: "invitation-letter",
    name: "Invitation letter",
    plural: "invitation letters",
    aliases: ["meeting invitation", "formal invitation letter", "event invitation"],
    summary:
      "An invitation letter asks someone to attend a meeting, event or ceremony and gives the date, place and how to reply.",
    match: {
      include: [
        "invitation*",
        "*einladung",
        "invitación",
        "invitacion",
        "invito",
        "uitnodiging",
        "zaproszenie",
        "pozvánka",
      ],
      exclude: ["bid", "tender*", "invitation to quote", "invitation to submit"],
    },
    related: ["meeting-agenda", "letter", "flyer", "press-release"],
  },
  {
    slug: "survey",
    name: "Survey and questionnaire",
    plural: "surveys and questionnaires",
    aliases: ["survey", "questionnaire", "research questionnaire"],
    summary:
      "A survey or questionnaire is a set of questions put to many people in the same form, so their answers can be compared and counted.",
    match: {
      include: [
        "survey",
        "surveys",
        "questionnaire*",
        "*fragebogen",
        "cuestionario",
        "encuesta",
        "questionario",
        "vragenlijst",
        "ankieta",
        "dotazník",
      ],
    },
    related: ["evaluation-form", "consent-form", "checklist", "case-study"],
  },
  {
    slug: "complaint-form",
    name: "Complaint form",
    plural: "complaint forms and procedures",
    aliases: ["complaint letter", "customer complaint form", "complaints procedure"],
    summary:
      "A complaint form lets someone report a problem to an organization, and a complaints procedure explains how it will be handled.",
    match: {
      include: [
        "complaint*",
        "*beschwerde*",
        "réclamation",
        "reclamation",
        "plainte",
        "queja",
        "quejas",
        "reclamación",
        "reclamacion",
        "reclamo",
        "klacht*",
        "reklamation",
      ],
    },
    related: ["policy", "standard-operating-procedure", "referral-form", "letter"],
  },
  {
    slug: "referral-form",
    name: "Referral form",
    plural: "referral forms",
    aliases: ["medical referral letter", "patient referral form", "service referral form"],
    summary:
      "A referral form passes a person from one service to another, such as a doctor to a specialist, with the reason and the details needed.",
    match: {
      include: ["referral*", "überweisung*", "derivación", "derivacion"],
    },
    related: ["consent-form", "application-form", "registration-form", "complaint-form"],
  },
  {
    slug: "application-form",
    name: "Application form",
    plural: "application forms",
    aliases: ["scholarship application", "loan application", "grant application form"],
    summary:
      "An application form is how a person or organization asks for something, such as a place, permit, grant or service, in the shape the provider sets.",
    match: {
      include: [
        "application form*",
        "application",
        "applications",
        "*antrag*",
        "formulaire de demande",
        "formulaire de candidature",
        "solicitud",
        "domanda",
        "aanvraag*",
        "candidature",
        "wniosek",
        "žádost",
      ],
      types: ["forms"],
    },
    related: ["job-application", "registration-form", "grant-proposal", "membership-form"],
  },
  {
    slug: "membership-form",
    name: "Membership form",
    plural: "membership forms",
    aliases: ["membership application", "membership agreement", "church membership form"],
    summary:
      "A membership form enrolls someone in a club, association or church and records their details, membership type and fees.",
    match: {
      include: [
        "membership*",
        "mitgliedsantrag",
        "*beitrittserklärung",
        "mitgliedschaft",
        "adhésion",
        "adhesion",
        "afiliación",
        "iscrizione socio",
        "lidmaatschap",
      ],
    },
    related: ["registration-form", "application-form", "volunteer-form", "terms-and-conditions"],
  },
  {
    slug: "checklist",
    name: "Checklist",
    plural: "checklists",
    aliases: ["orientation checklist", "inspection checklist", "onboarding checklist"],
    summary:
      "A checklist lists the items or steps to confirm, one per line, so nothing is missed when a task is done or inspected.",
    match: {
      include: [
        "checklist*",
        "check list",
        "*checkliste",
        "liste de contrôle",
        "liste de controle",
        "lista de verificación",
        "lista de verificacion",
        "lista de control",
        "lista di controllo",
        "controlelijst",
      ],
    },
    related: ["standard-operating-procedure", "evaluation-form", "action-plan", "manual"],
  },
  {
    slug: "action-plan",
    name: "Action plan",
    plural: "action plans",
    aliases: ["corrective action plan", "improvement plan", "strategic action plan"],
    summary:
      "An action plan lists the actions that will reach a goal, with who is responsible for each, by when and how progress will be measured.",
    match: {
      include: [
        "action plan*",
        "aktionsplan",
        "*maßnahmenplan",
        "plan d action",
        "plan de acción",
        "plan de accion",
        "piano d azione",
        "actieplan",
      ],
    },
    related: ["progress-report", "checklist", "policy", "proposal"],
  },
  {
    slug: "annual-report",
    name: "Annual report",
    plural: "annual reports",
    aliases: ["nonprofit annual report", "yearly report", "annual activity report"],
    summary:
      "An annual report reviews an organization's year: its activities, results, finances and plans, for members, funders or the public.",
    match: {
      include: [
        "annual report*",
        "*jahresbericht",
        "geschäftsbericht",
        "rapport annuel",
        "informe anual",
        "memoria anual",
        "relazione annuale",
        "jaarverslag",
        "årsrapport",
        "årsberetning",
        "sprawozdanie roczne",
        "výroční zpráva",
      ],
    },
    related: ["report", "progress-report", "fact-sheet", "press-release"],
  },
  {
    slug: "nomination-form",
    name: "Nomination form",
    plural: "nomination forms",
    aliases: ["award nomination form", "employee of the month nomination", "candidate nomination"],
    summary:
      "A nomination form puts a person or project forward for an award, role or election, with the reasons they deserve it.",
    match: {
      include: ["nomination*", "*nominierung", "nominación", "candidatura"],
    },
    related: ["application-form", "evaluation-form", "certificate", "registration-form"],
  },
  {
    slug: "case-study",
    name: "Case study",
    plural: "case studies",
    aliases: ["business case study", "teaching case study", "customer case study"],
    summary:
      "A case study examines one real situation, person or organization in depth to show what happened, why, and what can be learned.",
    match: {
      include: [
        "case stud*",
        "casestudy",
        "fallstudie",
        "étude de cas",
        "etude de cas",
        "estudio de caso",
        "caso di studio",
        "casestudie",
      ],
    },
    related: ["report", "abstract", "survey", "proposal"],
  },
  {
    slug: "press-release",
    name: "Press release",
    plural: "press releases",
    aliases: ["media release", "news release"],
    summary:
      "A press release announces news to journalists in a ready-to-use form: headline, dateline, key facts, quotes and a press contact.",
    match: {
      include: [
        "press release*",
        "media release",
        "news release",
        "*pressemitteilung*",
        "presseinformation",
        "communiqué de presse",
        "communique de presse",
        "comunicado de prensa",
        "comunicato stampa",
        "persbericht",
      ],
    },
    related: ["fact-sheet", "flyer", "letter", "annual-report"],
  },
  {
    slug: "fact-sheet",
    name: "Fact sheet",
    plural: "fact sheets and information sheets",
    aliases: ["information sheet", "info sheet", "patient information sheet"],
    summary:
      "A fact sheet summarizes the key facts about a topic, program or product on a page or two, for quick reading.",
    match: {
      include: [
        "fact sheet*",
        "factsheet*",
        "info sheet",
        "information sheet",
        "faktenblatt",
        "infoblatt",
        "*merkblatt",
        "fiche d information",
        "ficha informativa",
        "scheda informativa",
      ],
    },
    related: ["press-release", "flyer", "handbook", "report"],
  },
  {
    slug: "menu",
    name: "Menu",
    plural: "menus",
    aliases: ["restaurant menu", "school lunch menu", "menu card"],
    summary:
      "A menu lists the dishes on offer, often grouped by course or day and with prices or allergens.",
    match: {
      include: [
        "menu",
        "menus",
        "menü",
        "speisekarte",
        "*speiseplan",
        "menú",
        "menukaart",
        "jadłospis",
      ],
    },
    related: ["flyer", "invitation-letter", "fact-sheet", "checklist"],
  },
  {
    slug: "handbook",
    name: "Handbook",
    plural: "handbooks",
    aliases: ["employee handbook", "student handbook", "staff handbook"],
    summary:
      "A handbook gathers the rules, procedures and practical information members of an organization need, such as staff or students.",
    match: {
      include: ["*handbook*"],
    },
    related: ["manual", "policy", "standard-operating-procedure", "fact-sheet"],
  },
  {
    slug: "grant-proposal",
    name: "Grant proposal",
    plural: "grant proposals and funding applications",
    aliases: ["grant application", "funding application", "funding proposal"],
    summary:
      "A grant proposal asks a funder for money for a project, explaining the need, the plan, the budget and how results will be measured.",
    match: {
      include: [
        "grant proposal*",
        "grant application*",
        "funding application",
        "funding proposal",
        "*förderantrag",
        "demande de subvention",
        "solicitud de subvención",
        "solicitud de subvencion",
      ],
    },
    related: ["proposal", "application-form", "progress-report", "abstract"],
  },
  {
    slug: "flyer",
    name: "Flyer",
    plural: "flyers",
    aliases: ["event flyer", "information flyer", "leaflet"],
    summary:
      "A flyer is a single printed page that announces an event, service or campaign with a headline, key details and how to take part.",
    match: {
      include: ["flyer*", "flugblatt", "handzettel", "volante", "folleto", "volantino"],
    },
    related: ["press-release", "fact-sheet", "invitation-letter", "menu"],
  },
  {
    slug: "abstract",
    name: "Abstract",
    plural: "abstracts",
    aliases: ["conference abstract", "abstract template", "extended abstract"],
    summary:
      "An abstract summarizes a paper, talk or poster in one paragraph or page: the question, method, results and conclusion.",
    match: {
      include: ["abstract", "abstracts", "extended abstract"],
    },
    related: ["case-study", "cover-page", "proposal", "report"],
  },
];

const LETTERS = "a-zÀ-ɏͰ-ϿЀ-ӿ";
const SHORT_TERM_LENGTH = 4;

function escapeRegex(text: string): string {
  return text.replace(/[.^$|()[\]{}*+?\\]/g, "\\$&");
}

export function termPattern(term: string): string {
  const openStart = term.startsWith("*");
  const openEnd = term.endsWith("*") && term.length > 1;
  const words = term
    .replace(/^\*|\*$/g, "")
    .split(" ")
    .map(escapeRegex);
  const wordChars = words.join("").length <= SHORT_TERM_LENGTH ? `0-9${LETTERS}` : LETTERS;
  const start = openStart ? "" : `(?:^|[^${wordChars}])`;
  const end = openEnd ? "" : `(?:[^${wordChars}]|$)`;
  return start + words.join(`[^${LETTERS}0-9]*`) + end;
}

export function filenamePattern(terms: readonly string[]): string {
  return `(?:${terms.map(termPattern).join("|")})`;
}

export function likeAnchors(terms: readonly string[]): string[] {
  const words = [
    ...new Set(
      terms.map(
        (t) =>
          t
            .replace(/^\*|\*$/g, "")
            .split(" ")[0]
            ?.toLowerCase() ?? "",
      ),
    ),
  ];
  const needed = words.filter((w) => !words.some((other) => other !== w && w.includes(other)));
  return needed.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`);
}

export function exampleQueryParams(types: readonly ExampleType[] = EXAMPLE_TYPES) {
  const definitions = types.map((t) => ({
    slug: t.slug,
    anchors: likeAnchors(t.match.include),
    include: filenamePattern(t.match.include),
    exclude: t.match.exclude?.length ? filenamePattern(t.match.exclude) : null,
    types: t.match.types ?? null,
  }));
  return [JSON.stringify(definitions), SAMPLE_SIZE, CSV_ROW_LIMIT, MIN_SAMPLE_WORDS];
}

export const EXAMPLES_QUERY = `
WITH defs AS (
  SELECT slug, anchors, include, exclude, types
  FROM jsonb_to_recordset($1::text::jsonb)
    AS d(slug text, anchors text[], include text, exclude text, types text[])
),
anchors AS (
  SELECT array_agg(DISTINCT anchor) AS patterns FROM defs, unnest(defs.anchors) AS anchor
),
candidates AS MATERIALIZED (
  SELECT id, original_filename AS filename, lower(original_filename) AS lowered,
         document_type AS type, document_topic AS topic,
         ${LANGUAGE_CODE_SQL} AS language, word_count,
         classification_confidence::float8 AS confidence
  FROM documents, anchors
  WHERE status = 'uploaded' AND document_type IS NOT NULL
    AND lower(original_filename) LIKE ANY (anchors.patterns)
),
matched AS MATERIALIZED (
  SELECT d.slug, c.id, c.filename, c.type, c.topic, c.language, c.word_count, c.confidence
  FROM defs d
  CROSS JOIN LATERAL (
    SELECT * FROM (
      SELECT * FROM candidates c
      WHERE c.lowered LIKE ANY (d.anchors) AND (d.types IS NULL OR c.type = ANY (d.types))
      OFFSET 0
    ) anchored
    WHERE anchored.filename ~* d.include
      AND (d.exclude IS NULL OR anchored.filename !~* d.exclude)
    OFFSET 0
  ) c
),
corpus AS (
  SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY word_count) AS median_words
  FROM documents
  WHERE status = 'uploaded' AND document_type IS NOT NULL AND word_count > 0
),
totals AS (
  SELECT slug,
         COUNT(*)::int AS total,
         (COUNT(DISTINCT language) FILTER (WHERE ${KNOWN_LANGUAGE_SQL}))::int AS languages,
         (COUNT(*) FILTER (WHERE language = 'en'))::int AS english,
         (COUNT(*) FILTER (WHERE word_count > 0))::int AS measured,
         percentile_disc(ARRAY[0.25, 0.5, 0.75]) WITHIN GROUP (ORDER BY word_count)
           FILTER (WHERE word_count > 0) AS quartiles
  FROM matched
  GROUP BY slug
),
counts AS (
  SELECT slug, 'languages' AS facet, language AS id, COUNT(*)::int AS n FROM matched GROUP BY slug, language
  UNION ALL
  SELECT slug, 'topics', topic, COUNT(*)::int FROM matched WHERE topic IS NOT NULL GROUP BY slug, topic
  UNION ALL
  SELECT slug, 'types', type, COUNT(*)::int FROM matched GROUP BY slug, type
  UNION ALL
  SELECT slug, 'lengths', width_bucket(word_count, ARRAY[250, 500, 1000, 2500, 5000, 10000])::text, COUNT(*)::int
  FROM matched WHERE word_count > 0 GROUP BY 1, 3
),
facets AS (
  SELECT slug, jsonb_object_agg(facet, entries) AS facets
  FROM (
    SELECT slug, facet, jsonb_agg(jsonb_build_object('id', id, 'count', n) ORDER BY n DESC, id) AS entries
    FROM counts
    GROUP BY slug, facet
  ) f
  GROUP BY slug
),
distinct_names AS (
  SELECT DISTINCT ON (slug, lower(filename)) *
  FROM matched
  WHERE word_count >= $4
  ORDER BY slug, lower(filename), confidence DESC NULLS LAST, id
),
picks AS (
  SELECT *, row_number() OVER (PARTITION BY slug ORDER BY variety, confidence DESC NULLS LAST, id) AS pick
  FROM (
    SELECT *, row_number() OVER (PARTITION BY slug, language, topic ORDER BY confidence DESC NULLS LAST, id) AS variety
    FROM distinct_names
  ) ranked
),
samples AS (
  SELECT slug, jsonb_agg(jsonb_build_object(
           'id', id, 'filename', filename, 'type', type, 'topic', topic,
           'language', language, 'words', word_count, 'confidence', round(confidence::numeric, 3)::float8
         ) ORDER BY pick) AS samples
  FROM picks
  WHERE pick <= $2
  GROUP BY slug
),
listed AS (
  SELECT slug, jsonb_agg(jsonb_build_array(id, filename, type, topic, language, word_count, round(confidence::numeric, 3)::float8)
           ORDER BY confidence DESC NULLS LAST, id) AS rows
  FROM (
    SELECT *, row_number() OVER (PARTITION BY slug ORDER BY confidence DESC NULLS LAST, id) AS n
    FROM matched
  ) ordered
  WHERE n <= $3
  GROUP BY slug
)
SELECT t.slug, jsonb_build_object(
  'total', t.total,
  'languages', t.languages,
  'english', t.english,
  'measured', t.measured,
  'quartiles', COALESCE(to_jsonb(t.quartiles), '[]'::jsonb),
  'corpusMedianWords', (SELECT median_words FROM corpus),
  'facets', f.facets,
  'samples', COALESCE(s.samples, '[]'::jsonb),
  'rows', l.rows
) AS slice
FROM totals t
JOIN facets f USING (slug)
JOIN listed l USING (slug)
LEFT JOIN samples s USING (slug)
`;

export interface FacetCount {
  id: string;
  count: number;
}

export interface ExampleDocument {
  id: string;
  filename: string;
  type: DocumentType;
  topic: Topic | null;
  language: string;
  words: number | null;
  confidence: number | null;
}

export interface ExampleSlice {
  type: ExampleType;
  total: number;
  languageCount: number;
  english: number;
  measured: number;
  quartiles: readonly [number, number, number] | null;
  corpusMedianWords: number | null;
  languages: FacetCount[];
  topics: FacetCount[];
  types: FacetCount[];
  lengths: FacetCount[];
  samples: ExampleDocument[];
  rows: ExampleDocument[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function asFacetCounts(value: unknown): FacetCount[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Expected facet counts, got ${JSON.stringify(value)}`);
  return value.map((entry: unknown) => {
    if (isRecord(entry) && typeof entry.id === "string" && typeof entry.count === "number") {
      return { id: entry.id, count: entry.count };
    }
    throw new Error(`Unexpected facet count: ${JSON.stringify(entry)}`);
  });
}

function asDocument(fields: readonly unknown[]): ExampleDocument {
  const [id, filename, type, topic, language, words, confidence] = fields;
  if (
    typeof id === "string" &&
    typeof filename === "string" &&
    isDocumentType(type) &&
    (topic === null || isTopic(topic)) &&
    typeof language === "string" &&
    isNumberOrNull(words) &&
    isNumberOrNull(confidence)
  ) {
    return { id, filename, type, topic, language, words, confidence };
  }
  throw new Error(`Unexpected example document: ${JSON.stringify(fields)}`);
}

function asDocuments(value: unknown, shape: "objects" | "arrays"): ExampleDocument[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Expected documents, got ${JSON.stringify(value)}`);
  return value.map((entry: unknown) => {
    if (shape === "arrays" && Array.isArray(entry)) return asDocument(entry);
    if (shape === "objects" && isRecord(entry)) {
      return asDocument([
        entry.id,
        entry.filename,
        entry.type,
        entry.topic,
        entry.language,
        entry.words,
        entry.confidence,
      ]);
    }
    throw new Error(`Unexpected example document: ${JSON.stringify(entry)}`);
  });
}

function asQuartiles(value: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const items: readonly unknown[] = value;
  const [low, median, high] = items;
  if (typeof low === "number" && typeof median === "number" && typeof high === "number") {
    return [low, median, high];
  }
  return null;
}

const TYPES_BY_SLUG = new Map(EXAMPLE_TYPES.map((t) => [t.slug, t]));

export function parseExampleRows(rows: readonly unknown[]): ExampleSlice[] {
  const slices = rows.map((row) => {
    if (!isRecord(row) || typeof row.slug !== "string" || !isRecord(row.slice)) {
      throw new Error(`Unexpected example row: ${JSON.stringify(row)}`);
    }
    const type = TYPES_BY_SLUG.get(row.slug);
    if (!type) throw new Error(`Unknown example type: ${row.slug}`);
    const { slice } = row;
    const facets = isRecord(slice.facets) ? slice.facets : {};
    const numbers = [slice.total, slice.languages, slice.english, slice.measured];
    const [total, languageCount, english, measured] = numbers;
    if (
      typeof total !== "number" ||
      typeof languageCount !== "number" ||
      typeof english !== "number" ||
      typeof measured !== "number" ||
      !isNumberOrNull(slice.corpusMedianWords ?? null)
    ) {
      throw new Error(`Unexpected totals for ${row.slug}: ${JSON.stringify(numbers)}`);
    }
    const corpusMedianWords =
      typeof slice.corpusMedianWords === "number" ? slice.corpusMedianWords : null;
    return {
      type,
      total,
      languageCount,
      english,
      measured,
      quartiles: asQuartiles(slice.quartiles),
      corpusMedianWords,
      languages: asFacetCounts(facets.languages),
      topics: asFacetCounts(facets.topics),
      types: asFacetCounts(facets.types),
      lengths: asFacetCounts(facets.lengths),
      samples: asDocuments(slice.samples, "objects"),
      rows: asDocuments(slice.rows, "arrays"),
    };
  });
  const order = new Map(EXAMPLE_TYPES.map((t, i) => [t.slug, i]));
  return slices.sort((a, b) => (order.get(a.type.slug) ?? 0) - (order.get(b.type.slug) ?? 0));
}

export function publishedSlices(slices: readonly ExampleSlice[]): ExampleSlice[] {
  const published = slices.filter((s) => s.total >= MIN_EXAMPLES);
  if (published.length === 0) {
    throw new Error(
      `No example type has ${MIN_EXAMPLES} matching documents; refusing to build empty pages`,
    );
  }
  return published;
}

const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], { type: "language" });

export function languageName(code: string): string {
  if (code === UNKNOWN_LANGUAGE) return "Unknown";
  try {
    return LANGUAGE_NAMES.of(code) ?? code;
  } catch {
    return code;
  }
}

export const LENGTH_BUCKETS = [
  "Under 250",
  "250–499",
  "500–999",
  "1,000–2,499",
  "2,500–4,999",
  "5,000–9,999",
  "10,000+",
] as const;

export function lengthHistogram(slice: ExampleSlice) {
  const byBucket = new Map(slice.lengths.map((l) => [Number(l.id), l.count]));
  return LENGTH_BUCKETS.map((label, bucket) => {
    const count = byBucket.get(bucket) ?? 0;
    return { label, count, share: slice.measured > 0 ? count / slice.measured : 0 };
  });
}

export const CSV_COLUMNS = [
  "id",
  "filename",
  "type",
  "topic",
  "language",
  "word_count",
  "confidence",
  "docx_url",
  "text_url",
] as const;

function csvField(value: string | number | null): string {
  if (value === null) return "";
  const text =
    typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function documentUrl(id: string): string {
  return `https://docxcorp.us/documents/${id}.docx`;
}

export function textUrl(id: string): string {
  return `https://docxcorp.us/extracted/${id}.txt`;
}

export function examplesCsv(rows: readonly ExampleDocument[]): string {
  const lines = rows.map((r) =>
    [
      r.id,
      r.filename,
      r.type,
      r.topic,
      r.language,
      r.words,
      r.confidence,
      documentUrl(r.id),
      textUrl(r.id),
    ]
      .map(csvField)
      .join(","),
  );
  return `${[CSV_COLUMNS.join(","), ...lines].join("\r\n")}\r\n`;
}
