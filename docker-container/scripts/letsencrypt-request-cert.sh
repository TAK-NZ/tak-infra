#!/bin/bash
set -euo pipefail
# LETSENCRYPT_DIR exists for the tests
LETSENCRYPT_DIR="${LETSENCRYPT_DIR:-/etc/letsencrypt}"

# Validate required environment variables
validate_environment() {
    local missing_vars=()
    
    [[ -z "${ECS_Cluster_Name:-}" ]] && missing_vars+=("ECS_Cluster_Name")
    [[ -z "${ECS_Service_Name:-}" ]] && missing_vars+=("ECS_Service_Name")
    
    if [[ ${#missing_vars[@]} -gt 0 ]]; then
        echo "Error: Missing required environment variables: ${missing_vars[*]}"
        exit 1
    fi
}

# Function to trigger ECS deployment
trigger_ecs_deployment() {
    echo "Certbot - Triggering ECS service deployment..."
    if ! aws ecs update-service --cluster "${ECS_Cluster_Name}" --service "${ECS_Service_Name}" --force-new-deployment 2>/tmp/aws_error.log; then
        echo "Error: Failed to update ECS service"
        echo "AWS CLI Error:"
        cat /tmp/aws_error.log
        return 1
    fi
}

# Function to determine certificate action
determine_cert_action() {
    local issuer="$1"
    local requested_type="${TAKSERVER_QuickConnect_LetsEncrypt_CertType,,}"
    
    case "$issuer" in
        *STAGING*)
            case "$requested_type" in
                "staging") echo "keep" ;;
                "production") echo "regenerate" ;;
                *) echo "fallback" ;;
            esac
            ;;
        *"Let's Encrypt"*)
            case "$requested_type" in
                "production") echo "keep" ;;
                "staging") echo "regenerate" ;;
                *) echo "fallback" ;;
            esac
            ;;
        *)
            case "$requested_type" in
                "production"|"staging") echo "regenerate" ;;
                *) echo "fallback" ;;
            esac
            ;;
    esac
}

# Function to validate certbot command
validate_certbot_command() {
    local domain="$1"
    local email="$2"
    
    if [[ ! "$domain" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]{0,61}[a-zA-Z0-9]?\.[a-zA-Z]{2,}$ ]]; then
        echo "Error: Invalid domain format: $domain"
        return 1
    fi
    
    if [[ -n "$email" && "$email" != "admin@example.com" && ! "$email" =~ ^[^@]+@[^@]+\.[^@]+$ ]]; then
        echo "Error: Invalid email format: $email"
        return 1
    fi
    
    if ! command -v certbot >/dev/null 2>&1; then
        echo "Error: certbot command not found"
        return 1
    fi
    
    return 0
}

# Function to execute certbot with logging
execute_certbot() {
    local domain="$1"
    local email="$2"
    local test_cert_flag="$3"
    
    if [[ -z "$email" || "$email" == "admin@example.com" ]]; then
        echo "Certbot - Executing: certbot certonly -v ${test_cert_flag}--dns-route53 -d \"$domain\" --register-unsafely-without-email --non-interactive --agree-tos"
        
        certbot certonly -v ${test_cert_flag}--dns-route53 \
            -d "$domain" \
            --register-unsafely-without-email \
            --non-interactive \
            --agree-tos \
            --cert-name "$domain" \
            --deploy-hook /opt/tak/scripts/letsencrypt-deploy-hook-script.sh
    else
        local masked_email="${email%%@*}@***"
        echo "Certbot - Executing: certbot certonly -v ${test_cert_flag}--dns-route53 -d \"$domain\" --email \"$masked_email\" --non-interactive --agree-tos"
        
        certbot certonly -v ${test_cert_flag}--dns-route53 \
            -d "$domain" \
            --email "$email" \
            --non-interactive \
            --agree-tos \
            --cert-name "$domain" \
            --deploy-hook /opt/tak/scripts/letsencrypt-deploy-hook-script.sh
    fi
}

# Report a failed request: the metric CertbotRenewalFailure raises the alarm of #129 (#130)
report_failure() {
    "$(dirname "${BASH_SOURCE[0]}")/cert-metrics.sh" emit CertbotRenewalFailure 1 || true
}
# A certificate issued before DNS-01 (#247) renews with the standalone authenticator (HTTP-01 on TCP/80), which
# does not work behind a load balancer with more than one node. `certbot reconfigure` changes the stored renewal
# configuration after a successful dry run of the new method, so no new certificate is issued.
ensure_dns_authenticator() {
    local domain="$1"
    local conf="${LETSENCRYPT_DIR}/renewal/${domain}.conf"
    [[ -f "$conf" ]] || return 0
    if grep -Eq '^[[:space:]]*authenticator[[:space:]]*=[[:space:]]*dns-route53[[:space:]]*$' "$conf"; then
        return 0
    fi
    echo "Certbot - Renewal of ${domain} does not use DNS-01 - switching it to Route 53"
    if ! certbot reconfigure -v --cert-name "$domain" --dns-route53 --non-interactive; then
        echo "Certbot - Switching the renewal of ${domain} to DNS-01 failed"
        report_failure
        return 1
    fi
}
# Validate environment before proceeding
validate_environment

# Check if TAKSERVER_QuickConnect_LetsEncrypt_Domain is specified and a Let's Encrypt cert is requested
if [[ -z "${TAKSERVER_QuickConnect_LetsEncrypt_Domain+x}" || \
    -z "${TAKSERVER_QuickConnect_LetsEncrypt_CertType+x}" || \
    ( "${TAKSERVER_QuickConnect_LetsEncrypt_CertType,,}" != "production" && "${TAKSERVER_QuickConnect_LetsEncrypt_CertType,,}" != "staging" ) \
    ]]; then
    echo "TAK Server - Using self-signed certs instead of LetsEncrypt certs"
    
    # Clean up any existing LetsEncrypt certificates if switching away from LetsEncrypt
    if [[ -n "${TAKSERVER_QuickConnect_LetsEncrypt_Domain:-}" && -f "${LETSENCRYPT_DIR}/live/${TAKSERVER_QuickConnect_LetsEncrypt_Domain}/fullchain.pem" ]]; then
        echo "Certbot - Cleaning up existing LetsEncrypt certificates"
        certbot delete --cert-name "${TAKSERVER_QuickConnect_LetsEncrypt_Domain}" --non-interactive || true
        trigger_ecs_deployment
    fi
    
    mkdir -p "/opt/tak/certs/files/nodomainset" || true
    cp "/opt/tak/certs/files/takserver.jks" "/opt/tak/certs/files/nodomainset/letsencrypt.jks" || true        
    exit 0
fi

# If LetsEncrypt certs are present - check validity
if [ -f "${LETSENCRYPT_DIR}/live/${TAKSERVER_QuickConnect_LetsEncrypt_Domain}/fullchain.pem" ]; then
    echo "Certbot - Checking validity of existing certs for domain ${TAKSERVER_QuickConnect_LetsEncrypt_Domain}"

    # Extract the issuer from the certificate
    ISSUER=$(openssl x509 -noout -issuer -in "${LETSENCRYPT_DIR}/live/${TAKSERVER_QuickConnect_LetsEncrypt_Domain}/fullchain.pem")
    
    # Determine action based on certificate type and request
    ACTION=$(determine_cert_action "$ISSUER")
    
    case "$ACTION" in
        "keep")
            echo "Certbot - Certificate exists and matches request"
            ensure_dns_authenticator "${TAKSERVER_QuickConnect_LetsEncrypt_Domain}" || exit 1
            exit 0
            ;;
        "regenerate")
            echo "Certbot - Certificate type mismatch - Regenerating certs..."
            certbot delete --cert-name "${TAKSERVER_QuickConnect_LetsEncrypt_Domain}" --non-interactive || true
            ;;
        "fallback")
            echo "Certbot - Using self-signed certs instead of LetsEncrypt..."
            cp "/opt/tak/certs/files/takserver.jks" "/opt/tak/certs/files/${TAKSERVER_QuickConnect_LetsEncrypt_Domain}/letsencrypt.jks" || true
            trigger_ecs_deployment
            exit 0
            ;;
    esac
fi

# If no LetsEncrypt certs are present - either because they never were or they were just removed - generate a set
if [ ! -f "${LETSENCRYPT_DIR}/live/${TAKSERVER_QuickConnect_LetsEncrypt_Domain}/fullchain.pem" ]; then
    echo "Certbot - No existing certificates detected - Requesting new one for domain ${TAKSERVER_QuickConnect_LetsEncrypt_Domain}"

    # Validate certbot command before proceeding
    if ! validate_certbot_command "${TAKSERVER_QuickConnect_LetsEncrypt_Domain}" "${TAKSERVER_QuickConnect_LetsEncrypt_Email}"; then
        report_failure
        exit 1
    fi
    

    CertbotParameter=""
    if [ "${TAKSERVER_QuickConnect_LetsEncrypt_CertType,,}" != "production" ]; then
        CertbotParameter="--test-cert "
    fi

    # CERTBOT_ATTEMPTS and CERTBOT_RETRY_DELAY exist for the tests
    ATTEMPTS="${CERTBOT_ATTEMPTS:-10}"
    for i in $(seq 1 "${ATTEMPTS}"); do
        if execute_certbot "${TAKSERVER_QuickConnect_LetsEncrypt_Domain}" "${TAKSERVER_QuickConnect_LetsEncrypt_Email}" "${CertbotParameter}"; then
            break
        fi
        if [ "$i" -eq "${ATTEMPTS}" ]; then
            echo "Certbot - Failed after ${ATTEMPTS} attempts. Check that the task role may change the _acme-challenge TXT record of the hosted zone (docs/LETSENCRYPT.md)."
            report_failure
            exit 1
        fi
        echo "Certbot - Attempt $i/${ATTEMPTS} failed. DNS-01 validation failed - Retrying in ${CERTBOT_RETRY_DELAY:-30} seconds..."
        sleep "${CERTBOT_RETRY_DELAY:-30}"
    done
    # Save Certbot Cronjob
    cp "/etc/cron.d/certbot" "${LETSENCRYPT_DIR}/certbot.cron"

    echo "Certbot - New LetsEncrypt certs issued - Deploying new ECS task..."

    trigger_ecs_deployment
fi
