#!/bin/bash

# Test script for createCoreConfig.sh
# Tests various permutations of inputs and validates XML output

# shellcheck source=KmsCa/keystore-pass-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/../KmsCa/keystore-pass-env.sh"
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CREATE_SCRIPT="../../docker-container/scripts/createCoreConfig.sh"
VALIDATE_SCRIPT="./validateConfig.sh"
XSD_FILE="./CoreConfig.xsd"

# Update test files from TAK server zip if available
update_test_files() {
    local root_dir="$SCRIPT_DIR/../.."
    local cdk_json="$root_dir/cdk.json"
    
    # Extract TAK version from cdk.json
    local tak_version=$(grep -o '"version": "[^"]*"' "$cdk_json" | head -1 | cut -d'"' -f4)
    if [[ -z "$tak_version" ]]; then
        echo "Warning: Could not extract TAK version from cdk.json"
        return 0
    fi
    
    # Regular (takserver-docker-<v>.zip) or hardened (takserver-docker-hardened-<v>.zip) bundle
    local zip_file
    if ! zip_file=$(bash "$root_dir/docker/tak-server/find-tak-zip.sh" "$root_dir" "$tak_version" 2>/dev/null); then
        echo "Info: TAK server zip file not found for $tak_version in $root_dir"
        return 0
    fi
    
    echo "Updating test files from $zip_file..."
    
    # The vendor's internal zip folder name doesn't always match the zip filename/version
    # exactly (e.g. "takserver-docker-hardened-<version>" vs "takserver-docker-<version>"),
    # so match by wildcard instead of reconstructing the exact path.
    
    # Extract XSD file
    if unzip -o -j "$zip_file" "*/tak/CoreConfig.xsd" -d "$SCRIPT_DIR" 2>/dev/null; then
        echo "Updated CoreConfig.xsd"
    else
        echo "Warning: Could not extract CoreConfig.xsd from zip"
    fi
    
    # Extract validation script
    if unzip -o -j "$zip_file" "*/tak/validateConfig.sh" -d "$SCRIPT_DIR" 2>/dev/null; then
        chmod +x "$SCRIPT_DIR/validateConfig.sh"
        echo "Updated validateConfig.sh"
    else
        echo "Warning: Could not extract validateConfig.sh from zip"
    fi
}

# Update test files before running tests
update_test_files

# Validate OAuth TrustAllCerts attribute
validate_oauth_trustallcerts() {
    local xml_file="$1"
    
    # Check if TrustAllCerts environment variable is set to true
    if [[ "${TAKSERVER_CoreConfig_OAuthServer_TrustAllCerts,,}" == "true" ]]; then
        # Verify the attribute exists in the XML
        if ! grep -q 'trustAllCerts="true"' "$xml_file"; then
            echo "Missing trustAllCerts='true' attribute in OAuth authServer element"
            return 1
        fi
    fi
    
    return 0
}

# Validate mandatory sections function
validate_mandatory_sections() {
    local xml_file="$1"
    local missing_sections=()
    
    # Check for mandatory sections based on backup/docker-container/scripts/CoreConfig.ts
    local mandatory_sections=(
        "network"
        "auth"
        "submission"
        "subscription" 
        "repository"
        "repeater"
        "filter"
        "buffer"
        "dissemination"
        "certificateSigning"
        "security"
        "federation"
        "plugins"
        "cluster"
        "vbm"
    )
    
    for section in "${mandatory_sections[@]}"; do
        if ! grep -q "<$section" "$xml_file"; then
            missing_sections+=("$section")
        fi
    done
    
    # Check for mandatory child elements
    if ! grep -q "<input" "$xml_file"; then
        missing_sections+=("network/input")
    fi
    
    if ! grep -q "<connector" "$xml_file"; then
        missing_sections+=("network/connector")
    fi
    
    if ! grep -q "<ldap" "$xml_file"; then
        missing_sections+=("auth/ldap")
    fi
    
    if ! grep -q "<connection" "$xml_file"; then
        missing_sections+=("repository/connection")
    fi
    
    if ! grep -q "<tls" "$xml_file"; then
        missing_sections+=("security/tls")
    fi
    
    # Only check for federation-server if federation is enabled
    if [[ "${TAKSERVER_CoreConfig_Federation_EnableFederation,,}" != "false" ]]; then
        if ! grep -q "<federation-server" "$xml_file"; then
            missing_sections+=("federation/federation-server")
        fi
    fi
    
    if ! grep -q "<TAKServerCAConfig" "$xml_file"; then
        missing_sections+=("certificateSigning/TAKServerCAConfig")
    fi
    
    if ! grep -q "<certificateConfig" "$xml_file"; then
        missing_sections+=("certificateSigning/certificateConfig")
    fi
    
    if [ ${#missing_sections[@]} -gt 0 ]; then
        echo "Missing mandatory sections: ${missing_sections[*]}"
        return 1
    fi
    
    return 0
}

# Test counter
TEST_COUNT=0
PASS_COUNT=0
FAIL_COUNT=0

# Test function
run_test() {
    local test_name="$1"
    shift
    TEST_COUNT=$((TEST_COUNT + 1))
    
    echo "=== Test $TEST_COUNT: $test_name ==="
    
    # Set up test environment
    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    # Extract TAK version from cdk.json
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    
    # Set test-specific variables
    while [[ $# -gt 0 ]]; do
        export "$1"
        shift
    done
    
    # Create temp directory for test
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    
    # Create required directories in temp space
    mkdir -p tmp/test-tak/certs/files
    
    # Run the script with custom output path
    if bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        # Check for mandatory sections first
        if validate_mandatory_sections "$TEST_DIR/CoreConfig.xml" && validate_oauth_trustallcerts "$TEST_DIR/CoreConfig.xml"; then
            # Validate the generated XML
            if cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1; then
                echo "✅ PASS: $test_name"
                PASS_COUNT=$((PASS_COUNT + 1))
            else
                echo "❌ FAIL: $test_name - XML validation failed"
                echo "Validation output:"
                cat "$TEST_DIR/validation.log"
                FAIL_COUNT=$((FAIL_COUNT + 1))
            fi
        else
            echo "❌ FAIL: $test_name - Missing mandatory sections"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        fi
    else
        echo "❌ FAIL: $test_name - Script execution failed"
        echo "Script output:"
        cat "$TEST_DIR/test_output.log"
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    
    # Cleanup
    rm -rf "$TEST_DIR"
    
    # Unset test variables
    unset TAKSERVER_QuickConnect_LetsEncrypt_Domain
    unset TAKSERVER_CoreConfig_OAuthServer_Name
    unset TAKSERVER_CoreConfig_OAuthServer_TrustAllCerts
    unset TAKSERVER_CoreConfig_Federation_EnableFederation
    unset TAKSERVER_CoreConfig_Auth_LDAP_Userstring
    unset TAKSERVER_CoreConfig_Network_Connector_8443_EnableAdminUI
    unset TAKSERVER_CoreConfig_Filter_Injectionfilter_Enable
    unset TAKSERVER_CoreConfig_Filter_Qos_DeliveryRateLimiter_Enabled
    
    echo ""
}

echo "Starting CoreConfig.sh validation tests..."
echo "========================================"

# Test 1: Basic configuration (minimal required fields)
run_test "Basic Configuration"

# Test 2: With custom Let's Encrypt domain
run_test "Custom Let's Encrypt Domain" \
    "TAKSERVER_QuickConnect_LetsEncrypt_Domain=test.example.com"

# Test 3: With OAuth enabled
run_test "OAuth Configuration" \
    "TAKSERVER_CoreConfig_OAuthServer_Name=TestOAuth" \
    "TAKSERVER_CoreConfig_OAuthServer_Issuer=https://oauth.example.com" \
    "TAKSERVER_CoreConfig_OAuthServer_ClientId=test-client" \
    "TAKSERVER_CoreConfig_OAuthServer_Secret=test-secret" \
    "TAKSERVER_CoreConfig_OAuthServer_RedirectUri=https://tak.example.com/oauth" \
    "TAKSERVER_CoreConfig_OAuthServer_Scope=openid profile" \
    "TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint=https://oauth.example.com/auth" \
    "TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint=https://oauth.example.com/token" \
    "TAKSERVER_CoreConfig_OAuthServer_AccessTokenName=access_token" \
    "TAKSERVER_CoreConfig_OAuthServer_RefreshTokenName=refresh_token"

# Test 4: With Federation enabled
run_test "Federation Configuration" \
    "TAKSERVER_CoreConfig_Federation_EnableFederation=true" \
    "TAKSERVER_CoreConfig_Federation_WebBaseUrl=https://tak.example.com:8443/Marti"

# Test 5: With Federation disabled
run_test "Federation Disabled" \
    "TAKSERVER_CoreConfig_Federation_EnableFederation=false"

# Test 6: Custom LDAP settings
run_test "Custom LDAP Configuration" \
    "TAKSERVER_CoreConfig_Auth_LDAP_Userstring=uid={username},ou=people," \
    "TAKSERVER_CoreConfig_Auth_LDAP_Style=AD" \
    "TAKSERVER_CoreConfig_Auth_LDAP_GroupObjectClass=groupOfNames"

# Test 7: Custom connector settings
run_test "Custom Connector Configuration" \
    "TAKSERVER_CoreConfig_Network_Connector_8443_EnableAdminUI=false" \
    "TAKSERVER_CoreConfig_Network_Connector_8446_EnableWebtak=false"

# Test 8: OAuth + Federation combined
run_test "OAuth and Federation Combined" \
    "TAKSERVER_CoreConfig_OAuthServer_Name=CombinedTest" \
    "TAKSERVER_CoreConfig_OAuthServer_Issuer=https://oauth.example.com" \
    "TAKSERVER_CoreConfig_OAuthServer_ClientId=combined-client" \
    "TAKSERVER_CoreConfig_OAuthServer_Secret=combined-secret" \
    "TAKSERVER_CoreConfig_OAuthServer_RedirectUri=https://tak.example.com/oauth" \
    "TAKSERVER_CoreConfig_OAuthServer_Scope=openid" \
    "TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint=https://oauth.example.com/auth" \
    "TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint=https://oauth.example.com/token" \
    "TAKSERVER_CoreConfig_OAuthServer_AccessTokenName=access_token" \
    "TAKSERVER_CoreConfig_OAuthServer_RefreshTokenName=refresh_token" \
    "TAKSERVER_CoreConfig_Federation_EnableFederation=true"

# Test 9: Boolean value variations (test case sensitivity)
run_test "Boolean Variations" \
    "TAKSERVER_CoreConfig_Auth_X509groups=TRUE" \
    "TAKSERVER_CoreConfig_Auth_X509addAnonymous=False" \
    "TAKSERVER_CoreConfig_Federation_EnableFederation=True"

# Test 10: OAuth with TrustAllCerts
run_test "OAuth with TrustAllCerts" \
    "TAKSERVER_CoreConfig_OAuthServer_Name=TrustAllTest" \
    "TAKSERVER_CoreConfig_OAuthServer_Issuer=https://oauth.example.com" \
    "TAKSERVER_CoreConfig_OAuthServer_ClientId=trust-client" \
    "TAKSERVER_CoreConfig_OAuthServer_Secret=trust-secret" \
    "TAKSERVER_CoreConfig_OAuthServer_RedirectUri=https://tak.example.com/oauth" \
    "TAKSERVER_CoreConfig_OAuthServer_Scope=openid" \
    "TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint=https://oauth.example.com/auth" \
    "TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint=https://oauth.example.com/token" \
    "TAKSERVER_CoreConfig_OAuthServer_TrustAllCerts=true"

# Test 11: LDAP groupprefix, groupNameExtractorRegex, and the new user/group
# object class + connection pool timeout attributes
run_test "LDAP Group Attributes" \
    "TAKSERVER_CoreConfig_Auth_LDAP_Groupprefix=cn=tak_" \
    "TAKSERVER_CoreConfig_Auth_LDAP_GroupNameExtractorRegex=cn=tak_(.*?)(?:,|\$)" \
    "TAKSERVER_CoreConfig_Auth_LDAP_UserObjectClass=inetOrgPerson" \
    "TAKSERVER_CoreConfig_Auth_LDAP_GroupObjectClass=groupOfNames" \
    "TAKSERVER_CoreConfig_Auth_LDAP_EnableConnectionPool=false" \
    "TAKSERVER_CoreConfig_Auth_LDAP_ConnectionPoolTimeout=30000" \
    "TAKSERVER_CoreConfig_Auth_LDAP_UserBaseRDN=ou=users" \
    "TAKSERVER_CoreConfig_Auth_LDAP_GroupBaseRDN=ou=groups"

# Test 11: Empty optional values
run_test "Empty Optional Values" \
    "TAKSERVER_CoreConfig_Auth_LDAP_Groupprefix=" \
    "TAKSERVER_CoreConfig_Auth_LDAP_GroupNameExtractorRegex="

# Test 12: Dynamic attribute support
run_test "Dynamic Attribute Support" \
    "TAKSERVER_CoreConfig_Security_TLS_Context=TLSv1.2" \
    "TAKSERVER_CoreConfig_Federation_Server_TLS_Context=TLSv1.3"

# Test 13: Submission/Subscription attributes
run_test "Submission/Subscription Attributes" \
    "TAKSERVER_CoreConfig_Submission_IgnoreStaleMessages=true" \
    "TAKSERVER_CoreConfig_Submission_ValidateXml=true" \
    "TAKSERVER_CoreConfig_Subscription_ReloadPersistent=true"

# Test 13b: Filter and QoS switches (#127)
run_test "Injection filter and delivery rate limiter off" \
    "TAKSERVER_CoreConfig_Filter_Injectionfilter_Enable=false" \
    "TAKSERVER_CoreConfig_Filter_Qos_DeliveryRateLimiter_Enabled=false"
# Test 14: OIDC Discovery Trust only (e.g. CloudTAK trust with no WebTAK OAuth)
run_test "OIDC Discovery Trust Only" \
    "TAKSERVER_CoreConfig_OIDCDiscovery_Name=CloudTAK" \
    "TAKSERVER_CoreConfig_OIDCDiscovery_ClientId=discovery-client" \
    "TAKSERVER_CoreConfig_OIDCDiscovery_Secret=discovery-secret" \
    "TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri=https://map.example.com/login/redirect" \
    "TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri=https://account.example.com/application/o/cloudtak/.well-known/openid-configuration"

# Test 15: OAuthServer + OIDC Discovery settings together (WebTAK OAuth plus a
# discovery-based provider trust, e.g. CloudTAK, such as stale lines in an S3 file).
# TAK Server sends its web login to ONE entry, picked by the hash of the entry
# names, so a second entry can take over the login of ops.<domain>. Verifies that
# only the <authServer> is emitted, that the script says why, and that the XML is valid.
test_oauth_and_oidc_discovery_combined() {
    local test_name="OAuthServer with OIDC Discovery settings keeps one OAuth entry"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    export TAKSERVER_CoreConfig_OAuthServer_Name="WebTAK Account"
    export TAKSERVER_CoreConfig_OAuthServer_Issuer="/opt/tak/certs/files/oauth-public-key.pem"
    export TAKSERVER_CoreConfig_OAuthServer_ClientId="webtak-client"
    export TAKSERVER_CoreConfig_OAuthServer_Secret="webtak-secret"
    export TAKSERVER_CoreConfig_OAuthServer_RedirectUri="https://ops.example.com/login/redirect"
    export TAKSERVER_CoreConfig_OAuthServer_Scope="openid profile"
    export TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint="https://account.example.com/application/o/authorize/"
    export TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint="https://account.example.com/application/o/token/"
    export TAKSERVER_CoreConfig_OIDCDiscovery_Name="CloudTAK"
    export TAKSERVER_CoreConfig_OIDCDiscovery_ClientId="cloudtak-client"
    export TAKSERVER_CoreConfig_OIDCDiscovery_Secret="cloudtak-secret"
    export TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri="https://map.example.com/login/redirect"
    export TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri="https://account.example.com/application/o/cloudtak/.well-known/openid-configuration"

    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files

    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - Script execution failed"
        cat test_output.log
        FAIL_COUNT=$((FAIL_COUNT + 1))
    else
        # Only the authServer may be in the file, whatever the discovery settings say
        local auth_count=$(grep -c '<authServer ' "$TEST_DIR/CoreConfig.xml")
        local discovery_count=$(grep -c '<openIdDiscoveryConfiguration ' "$TEST_DIR/CoreConfig.xml")
        if [[ "$auth_count" != "1" ]]; then
            echo "❌ FAIL: $test_name - expected exactly one authServer element, found $auth_count"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        elif [[ "$discovery_count" != "0" ]]; then
            echo "❌ FAIL: $test_name - openIdDiscoveryConfiguration must not be emitted next to an authServer"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        elif ! grep -q "warning - TAK Server - OIDCDiscovery_Name (CloudTAK) is ignored" test_output.log; then
            echo "❌ FAIL: $test_name - the script must say that the discovery settings are ignored"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        elif grep -q 'cloudtak-secret\|cloudtak-client' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - CloudTAK values must not appear in CoreConfig.xml"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        elif cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1; then
            echo "✅ PASS: $test_name"
            PASS_COUNT=$((PASS_COUNT + 1))
        else
            echo "❌ FAIL: $test_name - XML validation failed"
            cat "$TEST_DIR/validation.log"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        fi
    fi
    rm -rf "$TEST_DIR"
    unset TAKSERVER_CoreConfig_OAuthServer_Name TAKSERVER_CoreConfig_OAuthServer_Issuer \
          TAKSERVER_CoreConfig_OAuthServer_ClientId TAKSERVER_CoreConfig_OAuthServer_Secret \
          TAKSERVER_CoreConfig_OAuthServer_RedirectUri TAKSERVER_CoreConfig_OAuthServer_Scope \
          TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint \
          TAKSERVER_CoreConfig_OIDCDiscovery_Name TAKSERVER_CoreConfig_OIDCDiscovery_ClientId \
          TAKSERVER_CoreConfig_OIDCDiscovery_Secret TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri \
          TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri
    echo ""
}

test_oauth_and_oidc_discovery_combined

# Test: the OIDC Discovery client secret of a stack with takserver.cloudtakOidc comes from Secrets Manager as
# CLOUDTAK_OIDC_CLIENT_SECRET and wins over the S3 file setting; without it the S3 file setting still works.
test_oidc_discovery_secret_from_secrets_manager() {
    local test_name="OIDC Discovery client secret from CLOUDTAK_OIDC_CLIENT_SECRET"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    export TAKSERVER_CoreConfig_OIDCDiscovery_Name="CloudTAK"
    export TAKSERVER_CoreConfig_OIDCDiscovery_ClientId="cloudtak-teststack"
    export TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri="https://map.example.com/api/login/oidc/callback"
    export TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri="https://account.example.com/application/o/cloudtak/.well-known/openid-configuration"

    local ok=true
    local case secret_attr
    for case in secrets-manager s3-file; do
        if [[ "$case" == "secrets-manager" ]]; then
            export CLOUDTAK_OIDC_CLIENT_SECRET="secret-from-secrets-manager"
            export TAKSERVER_CoreConfig_OIDCDiscovery_Secret="secret-from-s3-file"
            secret_attr='secret="secret-from-secrets-manager"'
        else
            unset CLOUDTAK_OIDC_CLIENT_SECRET
            export TAKSERVER_CoreConfig_OIDCDiscovery_Secret="secret-from-s3-file"
            secret_attr='secret="secret-from-s3-file"'
        fi
        TEST_DIR=$(mktemp -d)
        pushd "$TEST_DIR" > /dev/null
        mkdir -p tmp/test-tak/certs/files
        if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name ($case) - Script execution failed"
            cat test_output.log
            ok=false
        elif ! grep '<openIdDiscoveryConfiguration ' "$TEST_DIR/CoreConfig.xml" | grep -q -F "$secret_attr"; then
            echo "❌ FAIL: $test_name ($case) - expected $secret_attr in the openIdDiscoveryConfiguration element"
            ok=false
        elif [[ "$case" == "secrets-manager" ]] && grep -q 'secret-from-s3-file' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name ($case) - the S3 file value must not appear"
            ok=false
        elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
            echo "❌ FAIL: $test_name ($case) - XML validation failed"
            cat "$TEST_DIR/validation.log"
            ok=false
        fi
        popd > /dev/null
        rm -rf "$TEST_DIR"
    done

    if [[ "$ok" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    unset CLOUDTAK_OIDC_CLIENT_SECRET TAKSERVER_CoreConfig_OIDCDiscovery_Name TAKSERVER_CoreConfig_OIDCDiscovery_ClientId \
          TAKSERVER_CoreConfig_OIDCDiscovery_Secret TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri \
          TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri
    echo ""
}
test_oidc_discovery_secret_from_secrets_manager

# Test: 8089 input authRequired defaults to true (secure-by-default), and can
# be explicitly overridden to false.
#
# The CoreConfig XSD itself defaults authRequired to "false" (accept and
# archive unauthenticated connections with no identity/groups). We
# deliberately override that default to "true" in createCoreConfig.sh, so
# this test asserts both that the override is in effect when unset, and that
# an explicit env var still controls it.
test_input_8089_auth_required() {
    local test_name="Input 8089 AuthRequired defaults to true and is overridable"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"

    local overall_pass=true

    # Case 1: unset -> should default to authRequired="true"
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (default case)"
        cat test_output.log
        overall_pass=false
    elif ! grep -q '<input[^>]*authRequired="true"' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - default authRequired was not \"true\""
        grep '<input' "$TEST_DIR/CoreConfig.xml" || true
        overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - default case XML validation failed"
        cat "$TEST_DIR/validation.log"
        overall_pass=false
    fi
    rm -rf "$TEST_DIR"

    # Case 2: explicitly set to false -> should be overridable
    export TAKSERVER_CoreConfig_Network_Input_8089_AuthRequired=false
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (override case)"
        cat test_output.log
        overall_pass=false
    elif ! grep -q '<input[^>]*authRequired="false"' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - explicit authRequired=false override did not apply"
        grep '<input' "$TEST_DIR/CoreConfig.xml" || true
        overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - override case XML validation failed"
        cat "$TEST_DIR/validation.log"
        overall_pass=false
    fi
    rm -rf "$TEST_DIR"
    unset TAKSERVER_CoreConfig_Network_Input_8089_AuthRequired

    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}

test_input_8089_auth_required

# Test: TLS settings. 8089 takes TLS 1.3 only and the web ports AES-256-GCM suites only, both overridable
test_tls_settings() {
    local test_name="TLS versions on 8089 and web cipher suites have defaults and are overridable"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"

    local overall_pass=true case_name versions ciphers
    local default_ciphers="TLS_AES_256_GCM_SHA384,TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384"

    for case_name in default override; do
        if [[ "$case_name" == "default" ]]; then
            versions="TLSv1.3"; ciphers="$default_ciphers"
        else
            versions="TLSv1.2,TLSv1.3"; ciphers="TLS_AES_128_GCM_SHA256,TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256"
            export TAKSERVER_CoreConfig_Network_Input_8089_CoreVersion2TlsVersions="$versions"
            export TAKSERVER_CoreConfig_Network_WebCiphers="$ciphers"
        fi

        TEST_DIR=$(mktemp -d)
        cd "$TEST_DIR"
        mkdir -p tmp/test-tak/certs/files

        if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name - script execution failed ($case_name case)"
            cat test_output.log
            overall_pass=false
        elif ! grep -q "<input[^>]*coreVersion2TlsVersions=\"$versions\"" "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - 8089 TLS versions are not $versions ($case_name case)"
            grep '<input' "$TEST_DIR/CoreConfig.xml" || true
            overall_pass=false
        elif ! grep -q "<network[^>]*webCiphers=\"$ciphers\"" "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - web cipher suites are not the expected list ($case_name case)"
            grep '<network' "$TEST_DIR/CoreConfig.xml" || true
            overall_pass=false
        elif ! grep -q '<tls context="TLSv1.3" keystore="JKS"' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - <security><tls> does not set context TLSv1.3, so LDAPS would offer TLS 1.2 only ($case_name case)"
            grep '<tls ' "$TEST_DIR/CoreConfig.xml" || true
            overall_pass=false
        elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
            echo "❌ FAIL: $test_name - XML validation failed ($case_name case)"
            cat "$TEST_DIR/validation.log"
            overall_pass=false
        fi
        cd "$SCRIPT_DIR"
        rm -rf "$TEST_DIR"
    done
    unset TAKSERVER_CoreConfig_Network_Input_8089_CoreVersion2TlsVersions TAKSERVER_CoreConfig_Network_WebCiphers

    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi

    echo ""
}

test_tls_settings

# Test: X.509 certificate revocation checking defaults to true
# (secure-by-default), and can be explicitly overridden to false.
#
# The CoreConfig XSD itself defaults x509checkRevocation to "false" (accept
# any X.509 client cert during authentication regardless of whether it has
# been revoked in the certificate table). We deliberately override that
# default to "true" in createCoreConfig.sh, so this test asserts both that
# the override is in effect when unset, and that an explicit env var still
# controls it.
test_x509_check_revocation() {
    local test_name="Auth X509checkRevocation defaults to true and is overridable"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"

    local overall_pass=true

    # Case 1: unset -> should default to x509checkRevocation="true"
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (default case)"
        cat test_output.log
        overall_pass=false
    elif ! grep -q '<auth[^>]*x509checkRevocation="true"' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - default x509checkRevocation was not \"true\""
        grep '<auth' "$TEST_DIR/CoreConfig.xml" || true
        overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - default case XML validation failed"
        cat "$TEST_DIR/validation.log"
        overall_pass=false
    fi
    rm -rf "$TEST_DIR"

    # Case 2: explicitly set to false -> should be overridable
    export TAKSERVER_CoreConfig_Auth_X509checkRevocation=false
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (override case)"
        cat test_output.log
        overall_pass=false
    elif ! grep -q '<auth[^>]*x509checkRevocation="false"' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - explicit x509checkRevocation=false override did not apply"
        grep '<auth' "$TEST_DIR/CoreConfig.xml" || true
        overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - override case XML validation failed"
        cat "$TEST_DIR/validation.log"
        overall_pass=false
    fi
    rm -rf "$TEST_DIR"
    unset TAKSERVER_CoreConfig_Auth_X509checkRevocation

    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}

test_x509_check_revocation

# Cluster mode (#9): TAK_NATS_URL turns on <cluster> with the NATS URL, validates the URL, and leaves the single-node file alone
test_cluster_nats() {
    local test_name="Cluster element follows TAK_NATS_URL"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="
    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    local overall_pass=true
    local url
    # Case 1: unset -> an empty <cluster/> (cluster disabled by the XSD default)
    TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script failed (unset)"; cat test_output.log; overall_pass=false
    elif xmlstarlet sel -N c="http://bbn.com/marti/xml/config" -t -v "/c:Configuration/c:cluster/@enabled" "$TEST_DIR/CoreConfig.xml" 2>/dev/null | grep -q .; then
        echo "❌ FAIL: $test_name - cluster has an enabled attribute without TAK_NATS_URL"; overall_pass=false
    fi
    rm -rf "$TEST_DIR"
    # Case 2: one URL, and a list -> enabled="true" with natsURL, and the file validates against the XSD
    for url in "nats://nats.tak-demo.local:4222" "nats://10.0.1.1:4222,nats://10.0.2.2:4222,nats://nats3:4222"; do
        export TAK_NATS_URL="$url"
        TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files
        if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name - script failed ($url)"; cat test_output.log; overall_pass=false
        elif [[ "$(xmlstarlet sel -N c="http://bbn.com/marti/xml/config" -t -v "/c:Configuration/c:cluster/@enabled" "$TEST_DIR/CoreConfig.xml")" != "true" ]] || \
             [[ "$(xmlstarlet sel -N c="http://bbn.com/marti/xml/config" -t -v "/c:Configuration/c:cluster/@natsURL" "$TEST_DIR/CoreConfig.xml")" != "$url" ]]; then
            echo "❌ FAIL: $test_name - cluster element does not carry enabled=true and natsURL=$url"; grep '<cluster' "$TEST_DIR/CoreConfig.xml" || true; overall_pass=false
        elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
            echo "❌ FAIL: $test_name - XML validation failed ($url)"; cat "$TEST_DIR/validation.log"; overall_pass=false
        fi
        rm -rf "$TEST_DIR"
    done
    # Case 3: a value that is not a NATS URL stops the script, and nothing of it reaches the file
    for url in 'http://nats:4222' 'nats://a"b:4222' 'nats://x/><evil:4222' 'nats://nats:4222;id' 'nats://'; do
        export TAK_NATS_URL="$url"
        TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files
        if bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name - accepted TAK_NATS_URL=$url"; overall_pass=false
        fi
        rm -rf "$TEST_DIR"
    done
    unset TAK_NATS_URL
    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}
test_cluster_nats
# Test 14: Federation configuration is preserved across regeneration
#
# CoreConfig.xml is otherwise fully regenerated from the template + S3/CDK
# environment variables on every container start. <federation> is the one
# exception: TAK Server itself writes admin-configured federation state
# (e.g. outgoing connections added via the Marti admin UI) back into
# CoreConfig.xml at runtime, so it must survive a regeneration or that
# state would be silently lost on the next container restart.
#
# This test simulates that runtime write by injecting a fake
# <federation-outgoing> element (the actual element TAK Server writes when
# an admin adds an outgoing federation connection) into a first-generated
# CoreConfig.xml, then re-running the generator against the same output
# path and asserting the injected element survived unchanged.
test_federation_preservation() {
    local test_name="Federation Configuration Preserved Across Regeneration"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    export TAKSERVER_CoreConfig_Federation_EnableFederation="true"

    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files

    # First run: generate a baseline CoreConfig.xml
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > first_run.log 2>&1; then
        echo "❌ FAIL: $test_name - first script run failed"
        cat first_run.log
        FAIL_COUNT=$((FAIL_COUNT + 1))
        rm -rf "$TEST_DIR"
        unset TAKSERVER_CoreConfig_Federation_EnableFederation
        echo ""
        return
    fi

    # Simulate TAK Server's runtime writeback: inject a fake outgoing
    # federation connection as a sibling of federation-server (this is where
    # TAK Server actually writes it, per the XSD and observed live behavior),
    # exactly as setAndSaveFederation() does when an admin adds one via the
    # admin UI.
    if ! xmlstarlet ed --inplace \
            -a "/*[local-name()='Configuration']/*[local-name()='federation']/*[local-name()='federation-server']" \
            -t elem -n "federation-outgoing" \
            -i "//*[local-name()='federation-outgoing'][last()]" -t attr -n "displayName" -v "TestFederate" \
            -i "//*[local-name()='federation-outgoing'][last()]" -t attr -n "address" -v "198.51.100.1" \
            -i "//*[local-name()='federation-outgoing'][last()]" -t attr -n "port" -v "9000" \
            -i "//*[local-name()='federation-outgoing'][last()]" -t attr -n "enabled" -v "true" \
            "$TEST_DIR/CoreConfig.xml" 2>inject.log; then
        echo "❌ FAIL: $test_name - could not inject test federation-outgoing element"
        cat inject.log
        FAIL_COUNT=$((FAIL_COUNT + 1))
        rm -rf "$TEST_DIR"
        unset TAKSERVER_CoreConfig_Federation_EnableFederation
        echo ""
        return
    fi

    # Second run: regenerate against the same output path
    if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > second_run.log 2>&1; then
        echo "❌ FAIL: $test_name - second script run failed"
        cat second_run.log
        FAIL_COUNT=$((FAIL_COUNT + 1))
        rm -rf "$TEST_DIR"
        unset TAKSERVER_CoreConfig_Federation_EnableFederation
        echo ""
        return
    fi

    # Assert the injected federation-outgoing element survived the regeneration
    if grep -q 'federation-outgoing.*displayName="TestFederate"' "$TEST_DIR/CoreConfig.xml"; then
        # Also make sure the regenerated file is still XSD-valid
        if cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1; then
            echo "✅ PASS: $test_name"
            PASS_COUNT=$((PASS_COUNT + 1))
        else
            echo "❌ FAIL: $test_name - regenerated file with preserved federation failed XML validation"
            cat "$TEST_DIR/validation.log"
            FAIL_COUNT=$((FAIL_COUNT + 1))
        fi
    else
        echo "❌ FAIL: $test_name - injected federation-outgoing element was lost on regeneration"
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi

    rm -rf "$TEST_DIR"
    unset TAKSERVER_CoreConfig_Federation_EnableFederation
    echo ""
}

test_federation_preservation

# Test: in a cluster the Ignite cache of the configuration is off, and <federation> is preserved from the live file of the
# control task, which is put aside once the stack is no cluster any more
test_cluster_live_config() {
    local test_name="Cluster: cacheConfig off, federation preserved from the live file of the control task"
    TEST_COUNT=$((TEST_COUNT + 1))

    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    export TAKSERVER_CoreConfig_Federation_EnableFederation=true

    local overall_pass=true
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    local out="$TEST_DIR/CoreConfig.xml" live="$TEST_DIR/CoreConfig.cluster-live.xml"
    fail_case() { echo "❌ FAIL: $test_name - $1"; cat "$TEST_DIR/test_output.log"; overall_pass=false; }
    run_create() { bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$out" > "$TEST_DIR/test_output.log" 2>&1 || fail_case "script execution failed"; }
    add_federate() { # file name
        xmlstarlet ed --inplace -a "/*[local-name()='Configuration']/*[local-name()='federation']/*[local-name()='federation-server']" -t elem -n federation-outgoing \
            -i "/*[local-name()='Configuration']/*[local-name()='federation']/*[local-name()='federation-outgoing'][last()]" -t attr -n displayName -v "$2" \
            -i "/*[local-name()='Configuration']/*[local-name()='federation']/*[local-name()='federation-outgoing'][last()]" -t attr -n address -v "$2.example.com" \
            -i "/*[local-name()='Configuration']/*[local-name()='federation']/*[local-name()='federation-outgoing'][last()]" -t attr -n port -v 9001 "$1"
    }

    export TAK_NATS_URL="nats://nats.example.local:4222"
    run_create
    grep -q '<cluster[^>]*cacheConfig="false"' "$out" || fail_case "cacheConfig is not false in cluster mode"

    # the config service saved an added federation to the live file; the output file does not have it
    cp "$out" "$live"
    add_federate "$live" added-in-cluster
    run_create
    grep -q 'added-in-cluster' "$out" || fail_case "the federation of the live file was not preserved"
    [[ -f "$live" ]] || fail_case "the live file is gone in cluster mode"

    unset TAK_NATS_URL
    run_create
    grep -q 'added-in-cluster' "$out" || fail_case "the federation was lost when the cluster was turned off"
    grep -q 'cacheConfig' "$out" && fail_case "cacheConfig is set without a cluster"
    [[ ! -e "$live" && -f "${live}.retired" ]] || fail_case "the live file was not put aside without a cluster"
    (cd "$SCRIPT_DIR" && ./validateConfig.sh "$out" > "$TEST_DIR/validation.log" 2>&1) || { tail -5 "$TEST_DIR/validation.log"; fail_case "XML validation failed"; }

    cd "$SCRIPT_DIR"
    rm -rf "$TEST_DIR"
    unset TAKSERVER_CoreConfig_Federation_EnableFederation

    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi

    echo ""
}

test_cluster_live_config


# Test: who signs client certificates. By default TAK Server does (CA="TAKServer" with its keystore). When the enrollment
# signer is active (the current Enrollment CA has its key in KMS), CoreConfig.xml has CA="MicrosoftCA" with a
# MicrosoftCAConfig for the signer on the loopback address and no TAKServerCAConfig; both validate against the XSD.
test_certificate_signing_mode() {
    local test_name="certificateSigning: TAKServer by default, MicrosoftCA when the enrollment signer is active"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="
    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"
    local overall_pass=true
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    # default: no signer script
    if ! ENROLLMENT_SIGNER_SCRIPT=/nonexistent bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (default case)"; cat test_output.log; overall_pass=false
    elif ! grep -q '<certificateSigning CA="TAKServer">' "$TEST_DIR/CoreConfig.xml" || ! grep -q '<TAKServerCAConfig' "$TEST_DIR/CoreConfig.xml" \
         || grep -q 'MicrosoftCAConfig' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - the default is not CA=\"TAKServer\" with a TAKServerCAConfig"; overall_pass=false
    fi
    rm -rf "$TEST_DIR"
    # active: a stub that answers `active` (exit 0) and `password`
    local stub
    stub="$(mktemp)"
    printf '#!/bin/bash\ncase "$1" in active) exit 0 ;; password) echo secret-pw ;; esac\n' > "$stub"
    chmod +x "$stub"
    TEST_DIR=$(mktemp -d)
    cd "$TEST_DIR"
    mkdir -p tmp/test-tak/certs/files
    if ! ENROLLMENT_SIGNER_SCRIPT="$stub" bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed (signer case)"; cat test_output.log; overall_pass=false
    elif ! grep -q '<certificateSigning CA="MicrosoftCA">' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - CA is not MicrosoftCA"; overall_pass=false
    elif grep -q 'TAKServerCAConfig' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - a TAKServerCAConfig is still there"; overall_pass=false
    elif ! grep -q '<MicrosoftCAConfig username="takserver" password="secret-pw" truststore="[^"]*truststore.jks" truststorePass="'"${TEST_KS_LEGACY}"'" svcUrl="https://localhost:8447" templateName="TAKClient"/>' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - MicrosoftCAConfig is not as expected"; grep -n 'MicrosoftCAConfig' "$TEST_DIR/CoreConfig.xml" || true; overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - signer case XML validation failed"; cat "$TEST_DIR/validation.log"; overall_pass=false
    fi
    rm -rf "$TEST_DIR" "$stub"
    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}
test_certificate_signing_mode
# Test: OCSP. enableOCSP="true" goes on the main <tls> element only when the enrollment signer says `ocsp` (a KMS
# Enrollment CA and PKI_ENROLLMENT_OCSP on); otherwise the attribute is absent. The <crl> elements stay either way.
test_ocsp_attribute() {
    local test_name="tls: enableOCSP only when the enrollment signer reports OCSP"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="
    export PostgresUsername="testuser" PostgresPassword="testpass" PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com" LDAP_SECURE_URL="ldaps://ldap.example.com:636" LDAP_Password="ldappass" StackName="TestStack"
    local overall_pass=true stub mode
    for mode in off active-only ocsp; do
        stub="$(mktemp)"
        case "$mode" in
            off) printf '#!/bin/bash\nexit 1\n' > "$stub" ;;
            active-only) printf '#!/bin/bash\ncase "$1" in active) exit 0 ;; password) echo pw ;; *) exit 1 ;; esac\n' > "$stub" ;;
            ocsp) printf '#!/bin/bash\ncase "$1" in active|ocsp) exit 0 ;; password) echo pw ;; esac\n' > "$stub" ;;
        esac
        chmod +x "$stub"
        TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files crl
        printf 'x' > crl/enrollment-ca-01.crl
        if ! TAK_CRL_DIR="$TEST_DIR/crl" ENROLLMENT_SIGNER_SCRIPT="$stub" bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name - script execution failed ($mode)"; cat test_output.log; overall_pass=false
        elif [[ "$mode" == "ocsp" ]] && ! grep -q 'keymanager="SunX509" enableOCSP="true">' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - no enableOCSP with OCSP on"; overall_pass=false
        elif [[ "$mode" == "ocsp" ]] && [[ "$(grep -c 'enableOCSP' "$TEST_DIR/CoreConfig.xml")" != "1" ]]; then
            echo "❌ FAIL: $test_name - enableOCSP must be on the main tls element only"; overall_pass=false
        elif [[ "$mode" != "ocsp" ]] && grep -q 'enableOCSP' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - enableOCSP without OCSP ($mode)"; overall_pass=false
        elif ! grep -q '<crl _name="enrollment-ca-01"' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - the CRL element is gone ($mode)"; overall_pass=false
        elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
            echo "❌ FAIL: $test_name - XML validation failed ($mode)"; cat "$TEST_DIR/validation.log"; overall_pass=false
        fi
        cd "$SCRIPT_DIR"; rm -rf "$TEST_DIR" "$stub"
    done
    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}
test_ocsp_attribute

# Test: TAK Server must not send the LDAP role to ATAK (#308). The attribute has to be set: left out, it defaults to takRole.
test_role_not_pushed() {
    local test_name="LDAP roleAttribute names an attribute no user has, so the role is not sent to ATAK"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="

    export PostgresUsername="testuser"
    export PostgresPassword="testpass"
    export PostgresURL="postgresql://localhost:5432/testdb"
    export LDAP_DN="dc=example,dc=com"
    export LDAP_SECURE_URL="ldaps://ldap.example.com:636"
    export LDAP_Password="ldappass"
    export StackName="TestStack"

    local overall_pass=true version
    for version in 5.4-RELEASE-19 5.5-RELEASE-58 5.9-RELEASE-43; do
        export TAK_VERSION="takserver-docker-${version}"
        TEST_DIR=$(mktemp -d)
        cd "$TEST_DIR"
        mkdir -p tmp/test-tak/certs/files
        if ! bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
            echo "❌ FAIL: $test_name - script execution failed ($version)"; cat test_output.log; overall_pass=false
        elif ! grep -q 'roleAttribute="takRoleNotPushed"' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - roleAttribute is missing or not takRoleNotPushed ($version)"; overall_pass=false
        elif ! grep -q 'colorAttribute="takColor"' "$TEST_DIR/CoreConfig.xml" || ! grep -q 'callsignAttribute="takCallsign"' "$TEST_DIR/CoreConfig.xml"; then
            echo "❌ FAIL: $test_name - callsign or team color is no longer sent ($version)"; overall_pass=false
        fi
        cd "$SCRIPT_DIR"; rm -rf "$TEST_DIR"
    done

    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}

test_role_not_pushed
# Test: mission tokens. Every keystore in mission-keys/ that opens becomes a <missionTls>, after <tls>; without any there is
# no element, and a keystore that does not open is left out (TAK Server stops at the first it cannot load).
test_mission_tls() {
    local test_name="security: one missionTls per earlier server key that opens"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="
    export PostgresUsername="testuser" PostgresPassword="testpass" PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export TAK_VERSION="takserver-docker-${tak_version:-5.4-RELEASE-19}"
    export LDAP_DN="dc=example,dc=com" LDAP_SECURE_URL="ldaps://ldap.example.com:636" LDAP_Password="ldappass" StackName="TestStack"
    local overall_pass=true name pass
    # a stack with the first-boot PKI: the passphrase is the random one of the stack, and an old keystore may still have the default
    export PKI_KMS_CA_KEYS="root-ca-01=arn:aws:kms:ap-southeast-2:123456789012:key/test"
    TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files keys empty
    for name in takserver-aaaa takserver-bbbb; do
        pass="$TEST_KS_PASS"; if [[ "$name" == takserver-bbbb ]]; then pass="atakatak"; fi
        keytool -genkeypair -alias takserver -keyalg RSA -keysize 2048 -validity 1 -dname "CN=$name" -keystore "keys/$name.jks" -storetype JKS -storepass "$pass" -keypass "$pass" > /dev/null 2>&1
    done
    printf 'not a keystore' > keys/takserver-cccc.jks
    if ! TAK_MISSION_KEYS_DIR="$TEST_DIR/empty" bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed"; cat test_output.log; overall_pass=false
    elif grep -q 'missionTls' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - missionTls without any earlier key"; overall_pass=false
    elif ! TAK_MISSION_KEYS_DIR="$TEST_DIR/keys" bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1; then
        echo "❌ FAIL: $test_name - script execution failed with keys"; cat test_output.log; overall_pass=false
    elif [[ "$(grep -o '<missionTls ' "$TEST_DIR/CoreConfig.xml" | wc -l)" != "2" ]]; then
        echo "❌ FAIL: $test_name - expected 2 missionTls elements"; grep -o '<missionTls[^>]*>' "$TEST_DIR/CoreConfig.xml" | sed 's/keystorePass="[^"]*"/keystorePass="*"/'; overall_pass=false
    elif ! grep -q 'takserver-bbbb.jks" keystorePass="atakatak"' "$TEST_DIR/CoreConfig.xml"; then
        echo "❌ FAIL: $test_name - a keystore keeps the passphrase that opens it"; overall_pass=false
    elif ! grep -q 'takserver-cccc.jks does not open' test_output.log; then
        echo "❌ FAIL: $test_name - no warning for the unreadable keystore"; overall_pass=false
    elif ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
        echo "❌ FAIL: $test_name - XML validation failed"; cat "$TEST_DIR/validation.log"; overall_pass=false
    fi
    cd "$SCRIPT_DIR"; rm -rf "$TEST_DIR"; unset PKI_KMS_CA_KEYS
    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}
test_mission_tls

# Test: the admin group applies to OAuth sign-ins too (TAK Server 5.9), and only where there is an <oauth> element.
test_oauth_admin_group() {
    local test_name="auth: the LDAP admin group is also the OAuth admin group"
    TEST_COUNT=$((TEST_COUNT + 1))
    echo "=== Test $TEST_COUNT: $test_name ==="
    export PostgresUsername="testuser" PostgresPassword="testpass" PostgresURL="postgresql://localhost:5432/testdb"
    local tak_version=$(grep -o '"version": "[^"]*"' "$SCRIPT_DIR/../../cdk.json" | head -1 | cut -d'"' -f4)
    export LDAP_DN="dc=example,dc=com" LDAP_SECURE_URL="ldaps://ldap.example.com:636" LDAP_Password="ldappass" StackName="TestStack"
    local overall_pass=true case_name version oauth group expected actual
    for case_name in "with-oauth:$tak_version:yes:ServerAdmin:ServerAdmin" "no-group:$tak_version:yes::" "no-oauth:$tak_version:no:ServerAdmin:" "older-server:5.8-RELEASE-1:yes:ServerAdmin:"; do
        IFS=: read -r case_name version oauth group expected <<< "$case_name"
        TEST_DIR=$(mktemp -d); cd "$TEST_DIR"; mkdir -p tmp/test-tak/certs/files
        (
            export TAK_VERSION="takserver-docker-$version"
            [[ -n "$group" ]] && export TAKSERVER_CoreConfig_Auth_LDAP_AdminGroup="$group"
            if [[ "$oauth" == yes ]]; then export TAKSERVER_CoreConfig_OAuthServer_Name="SSO" TAKSERVER_CoreConfig_OAuthServer_ClientId="id"; fi
            bash "$SCRIPT_DIR/$CREATE_SCRIPT" "$TEST_DIR/CoreConfig.xml" > test_output.log 2>&1
        ) || { echo "❌ FAIL: $test_name - script execution failed ($case_name)"; cat test_output.log; overall_pass=false; }
        actual="$(grep -o '<oauth [^>]*>' "$TEST_DIR/CoreConfig.xml" 2>/dev/null | grep -o 'adminGroup="[^"]*"' | cut -d'"' -f2)"
        if [[ "$actual" != "$expected" ]]; then
            echo "❌ FAIL: $test_name - $case_name: oauth adminGroup is '$actual', expected '$expected'"; overall_pass=false
        elif [[ "$case_name" != older-server ]] && ! (cd "$SCRIPT_DIR" && ./validateConfig.sh "$TEST_DIR/CoreConfig.xml" > "$TEST_DIR/validation.log" 2>&1); then
            echo "❌ FAIL: $test_name - XML validation failed ($case_name)"; cat "$TEST_DIR/validation.log"; overall_pass=false
        fi
        cd "$SCRIPT_DIR"; rm -rf "$TEST_DIR"
    done
    if [[ "$overall_pass" == "true" ]]; then
        echo "✅ PASS: $test_name"
        PASS_COUNT=$((PASS_COUNT + 1))
    else
        FAIL_COUNT=$((FAIL_COUNT + 1))
    fi
    echo ""
}
test_oauth_admin_group

echo "========================================"
echo "Test Results:"
echo "Total Tests: $TEST_COUNT"
echo "Passed: $PASS_COUNT"
echo "Failed: $((TEST_COUNT - PASS_COUNT))"
echo "========================================"

if [ $PASS_COUNT -eq $TEST_COUNT ]; then
    echo "🎉 All tests passed!"
    exit 0
else
    echo "❌ Some tests failed"
    exit 1
fi