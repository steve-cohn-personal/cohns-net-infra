# ---------------------------------------------------------------------------
# Billing guardrails — this is the consolidated payer (management) account, so a
# budget here covers spend across every member account.
#
#   * A monthly COST budget, credits excluded, with email alerts at forecast-to-exceed
#     and 100% actual — catches steady creep and end-of-month overruns. Credits are
#     excluded because a budget nets them out by default, and credits are exactly what
#     hid the 2026 Aurora regression from this budget for two months (see prod below).
#   * Cost Anomaly Detection — catches a spike a fixed threshold would miss: a
#     runaway resource can burn money while still "under budget" for the month.
#
# Budgets and Cost Explorer are global services (us-east-1 backed) and use the
# default provider fine. Anomaly detection needs Cost Explorer enabled on the
# account (it is) before it has data to analyze.
# ---------------------------------------------------------------------------

variable "billing_alert_emails" {
  description = "Addresses that receive budget + anomaly alerts."
  type        = list(string)
  default     = ["steve@cohns.net"]
}

variable "monthly_budget_usd" {
  description = "Monthly organization gross cost budget (USD, credits excluded). Alerts fire at 100% forecast and 100% actual."
  type        = string
  default     = "50"
}

variable "anomaly_impact_usd" {
  description = "Only alert on cost anomalies whose total impact is at least this many USD (suppresses cent-level noise)."
  type        = string
  default     = "10"
}

resource "aws_budgets_budget" "monthly" {
  name         = "${var.name_prefix}-monthly-cost"
  budget_type  = "COST"
  limit_amount = var.monthly_budget_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Gross usage: what the org would pay with no credits left. Excluding credits made
  # the old 80%-actual alert unusable: org gross usage was $41.61 in November 2026, so
  # 80% of $50 ($40) would fire at the end of nearly every month. Dropped, as for prod.
  cost_types {
    include_credit = false
  }

  # Over budget: actual spend past 100%.
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.billing_alert_emails
  }

  # Trending over: forecast to exceed 100% by month end.
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = var.billing_alert_emails
  }
}

# Prod on its own. The org budget above sums every account, so prod creeping up can
# hide under it, or get blamed for someone else's spike; this one watches prod alone.
# It lives here (the payer account, filtered by LinkedAccount) rather than in
# live/compute so tearing the API down can never take its own cost alarm with it.
#
# Why it exists: from 2026-09-01 a /readyz health check pinned prod's Aurora awake
# (~$45/mo) and nothing alerted. Promotional credits absorbed it, and a budget counts
# credits by default, so the org budget above saw a small net number the whole time.
# This one excludes credits: it measures what prod would cost with none left, which is
# the number that matters when they run out (they did, December 2026).
#
# Calibration: prod's gross usage was $37.30 in November 2026 (ALB $16.20, public IPv4
# $10.81, Fargate $8.89, Aurora $1.04 after the fix). $50 leaves ~30% headroom; a repeat
# of the Aurora regression forecasts ~$85 and trips the forecast alert within days.
# No 80%-actual alert: at a $38 baseline that is $40, so it would fire at the end of
# nearly every ordinary month and train you to ignore it.
variable "prod_monthly_budget_usd" {
  description = "Monthly gross cost budget (credits excluded) for the prod account alone (USD). Alerts at 100% actual and 100% forecast."
  type        = string
  default     = "50"
}

resource "aws_budgets_budget" "prod" {
  name         = "${var.name_prefix}-prod-monthly-cost"
  budget_type  = "COST"
  limit_amount = var.prod_monthly_budget_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "LinkedAccount"
    values = [aws_organizations_account.member["prod"].id]
  }

  cost_types {
    include_credit = false
  }

  # Trending over: forecast to exceed the budget by month end. The early warning.
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = var.billing_alert_emails
  }

  # Over budget: actual spend past 100%.
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.billing_alert_emails
  }
}

resource "aws_ce_anomaly_monitor" "services" {
  name              = "${var.name_prefix}-service-monitor"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

resource "aws_ce_anomaly_subscription" "alerts" {
  name             = "${var.name_prefix}-anomaly-alerts"
  frequency        = "DAILY"
  monitor_arn_list = [aws_ce_anomaly_monitor.services.arn]

  dynamic "subscriber" {
    for_each = var.billing_alert_emails
    content {
      type    = "EMAIL"
      address = subscriber.value
    }
  }

  # Digest an anomaly only once its cumulative impact clears the dollar floor, so
  # normal daily wiggle at this account's small scale doesn't page.
  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = [var.anomaly_impact_usd]
    }
  }
}

output "monthly_budget_name" {
  description = "The organization monthly cost budget."
  value       = aws_budgets_budget.monthly.name
}

output "prod_monthly_budget_name" {
  description = "The prod-account monthly cost budget."
  value       = aws_budgets_budget.prod.name
}
