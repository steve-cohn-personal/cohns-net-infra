variable "domain_name" {
  description = "Canonical domain for the site, e.g. www.cohns.net."
  type        = string
}

variable "alternate_domain_names" {
  description = "Additional names served by the same distribution, e.g. [\"steve.cohns.net\"]."
  type        = list(string)
  default     = []
}

variable "canonical_host" {
  description = "If set, every other name on the distribution 301s to this host (same path and query). Must be domain_name or one of alternate_domain_names. Null = serve all names as-is."
  type        = string
  default     = null

  validation {
    condition     = var.canonical_host == null || can(regex("^[a-z0-9.-]+$", var.canonical_host))
    error_message = "canonical_host must be a bare lowercase hostname (no scheme, port or path)."
  }
}

variable "hosted_zone_id" {
  description = "Route53 zone that owns these names. Passed in rather than looked up, so dev/stage can use delegated subzones."
  type        = string
}

variable "bucket_name" {
  description = "Override for the origin bucket name. Defaults to a name derived from domain_name."
  type        = string
  default     = null
}

variable "price_class" {
  description = "CloudFront price class. PriceClass_100 (US/EU) is plenty for a personal site."
  type        = string
  default     = "PriceClass_100"

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.price_class)
    error_message = "price_class must be PriceClass_100, PriceClass_200, or PriceClass_All."
  }
}

variable "versioning_enabled" {
  description = "Version objects in the origin bucket. Cheap insurance against a bad deploy."
  type        = bool
  default     = true
}

variable "content_security_policy" {
  description = "CSP header value. Null (the default) applies the module's strict built-in CSP; set a string to loosen it consciously."
  type        = string
  default     = null
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}
