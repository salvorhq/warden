import type { ResourceMeta, Sensitivity } from "./types.js";

type Entry = [key: string, uri: string, description: string, sensitivity: Sensitivity];

// "{name}" is replaced with the subject name from config.yaml.
const ENTRIES: Entry[] = [
  ["person_full_name", "vault://person/full_name", "{name}'s full legal name", "low"],
  ["person_dob", "vault://person/dob", "{name}'s date of birth", "high"],
  ["person_nationality", "vault://person/nationality", "{name}'s nationality or nationalities", "medium"],
  ["person_passport_number", "vault://person/passport_number", "{name}'s passport number and its expiry date", "high"],
  ["person_phone", "vault://person/phone", "{name}'s mobile phone number", "medium"],
  ["person_email", "vault://person/email", "{name}'s personal email address", "medium"],
  ["home_address", "vault://home/address", "{name}'s home street address", "high"],
  ["family_partner_name", "vault://family/partner_name", "The name of {name}'s partner", "medium"],
  ["family_children_names", "vault://family/children_names", "The first and last names of {name}'s children", "medium"],
  ["family_children_dobs", "vault://family/children_dobs", "The dates of birth of {name}'s children", "high"],
  ["family_children_schools", "vault://family/children_schools", "The schools that {name}'s children go to", "high"],
  ["health_allergies", "vault://health/allergies", "{name}'s food and medicine allergies", "medium"],
  ["health_dietary_needs", "vault://health/dietary_needs", "{name}'s dietary needs and foods {name} does not eat", "low"],
  ["health_doctor", "vault://health/doctor", "The name and contact details of {name}'s doctor", "high"],
  ["finance_bank_name", "vault://finance/bank_name", "The name of {name}'s bank", "medium"],
  ["finance_iban", "vault://finance/iban", "{name}'s bank account number (IBAN)", "high"],
  ["finance_tax_id", "vault://finance/tax_id", "{name}'s tax identification number", "high"],
  ["pref_wines", "vault://preferences/wines", "The wines {name} likes to drink", "low"],
  ["pref_cuisines", "vault://preferences/cuisines", "The cuisines and restaurants {name} likes", "low"],
  ["pref_hotels", "vault://preferences/hotels", "{name}'s hotel preferences", "low"],
  ["pref_airlines", "vault://preferences/airlines", "{name}'s preferred airlines and seat preferences", "low"],
  ["pref_frequent_flyer", "vault://preferences/frequent_flyer", "{name}'s frequent-flyer programs and member numbers", "medium"],
];

export function vaultId(uri: string): string {
  return uri.replace(/^vault:\/\//, "");
}

export function buildCatalog(subjectName: string): ResourceMeta[] {
  return ENTRIES.map(([key, uri, description, sensitivity]) => ({
    key,
    uri,
    description: description.replaceAll("{name}", subjectName),
    sensitivity,
  }));
}
