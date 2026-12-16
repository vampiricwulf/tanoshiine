/*
 * Passkey (WebAuthn) verification for staff login.
 *
 * Only what this site needs: discoverable credentials with user
 * verification, no attestation. The browser hands us the credential's public
 * key in SPKI form (AuthenticatorAttestationResponse.getPublicKey()), so
 * there is no CBOR/COSE parsing. An attestation of format "none" is unsigned
 * anyway; what vouches for a new key is the logged in session registering it.
 *
 * Pure functions, no I/O. Binary values travel as unpadded base64url.
 */

var crypto = require('crypto');

// COSE algorithm identifiers we accept, mapped to the node key type
var ALGORITHMS = {
	'-7': 'ec',        // ES256
	'-257': 'rsa',     // RS256
	'-8': 'ed25519',   // EdDSA
};
exports.ALGORITHM_IDS = [-7, -257, -8];

var FLAG_USER_PRESENT = 0x01,
    FLAG_USER_VERIFIED = 0x04,
    FLAG_ATTESTED_DATA = 0x40;

function encode(buf) {
	return Buffer.from(buf).toString('base64')
		.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
exports.encode = encode;

function decode(str) {
	if (typeof str != 'string' || !/^[A-Za-z0-9_-]*$/.test(str))
		return null;
	return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
exports.decode = decode;

exports.new_challenge = function () {
	return encode(crypto.randomBytes(32));
};

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest();
}

function equal(a, b) {
	return a.length == b.length && crypto.timingSafeEqual(a, b);
}

// Checks the browser's statement of what the ceremony was for.
// Returns an error string, or null.
function check_client_data(raw, type, expect) {
	var data;
	try {
		data = JSON.parse(raw.toString('utf8'));
	}
	catch (e) {
		return 'Malformed client data.';
	}
	if (!data || data.type !== type)
		return 'Wrong ceremony type.';
	if (typeof data.challenge != 'string' || !equal(
			Buffer.from(data.challenge), Buffer.from(expect.challenge)))
		return 'Challenge mismatch.';
	if (data.origin !== expect.origin) {
		return 'Origin mismatch: got ' + String(data.origin).slice(0, 100)
			+ ', expected ' + expect.origin + '.';
	}
	if (data.crossOrigin === true)
		return 'Cross-origin use is not allowed.';
	return null;
}

// Checks the authenticator's part. Returns {error} or {flags, counter}.
function check_authenticator_data(auth, expect) {
	if (auth.length < 37)
		return {error: 'Authenticator data is too short.'};
	if (!equal(auth.slice(0, 32), sha256(Buffer.from(expect.rpId))))
		return {error: 'Credential is for another site.'};
	var flags = auth[32];
	if (!(flags & FLAG_USER_PRESENT))
		return {error: 'User presence was not confirmed.'};
	// A passkey stands in for the password, so the device has to have
	// checked who is holding it (biometrics or PIN).
	if (!(flags & FLAG_USER_VERIFIED))
		return {error: 'User verification is required.'};
	return {flags: flags, counter: auth.readUInt32BE(33)};
}

function import_key(spki, alg) {
	var type = ALGORITHMS[alg];
	if (!type)
		return null;
	try {
		var key = crypto.createPublicKey(
				{key: spki, format: 'der', type: 'spki'});
		return key.asymmetricKeyType === type ? key : null;
	}
	catch (e) {
		return null;
	}
}

/*
 * A new passkey being registered.
 * response: {id, clientDataJSON, authenticatorData, publicKey, alg}
 * expect: {challenge, origin, rpId}
 * Returns {error} or {id, publicKey, alg, counter}, to be stored.
 */
exports.verify_registration = function (response, expect) {
	var clientData = decode(response.clientDataJSON),
	    auth = decode(response.authenticatorData),
	    spki = decode(response.publicKey),
	    id = decode(response.id),
	    alg = parseInt(response.alg, 10);
	if (!clientData || !auth || !spki || !id || !id.length)
		return {error: 'Malformed registration.'};

	var err = check_client_data(clientData, 'webauthn.create', expect);
	if (err)
		return {error: err};
	var checked = check_authenticator_data(auth, expect);
	if (checked.error)
		return checked;

	// The credential ID the browser reports has to be the one the
	// authenticator says it made: AAGUID (16), ID length (2), ID.
	if (!(checked.flags & FLAG_ATTESTED_DATA) || auth.length < 55)
		return {error: 'No credential in registration.'};
	var idLength = auth.readUInt16BE(53);
	if (auth.length < 55 + idLength
			|| !equal(auth.slice(55, 55 + idLength), id))
		return {error: 'Credential ID mismatch.'};
	if (id.length > 1023)
		return {error: 'Credential ID is too long.'};

	if (!import_key(spki, alg))
		return {error: 'Unsupported passkey algorithm.'};
	return {
		id: encode(id),
		publicKey: encode(spki),
		alg: alg,
		counter: checked.counter,
	};
};

/*
 * A login with a stored passkey.
 * response: {clientDataJSON, authenticatorData, signature}
 * expect: {challenge, origin, rpId, publicKey, alg, counter}
 * Returns {error} or {counter}, the new signature counter to store.
 */
exports.verify_assertion = function (response, expect) {
	var clientData = decode(response.clientDataJSON),
	    auth = decode(response.authenticatorData),
	    signature = decode(response.signature);
	if (!clientData || !auth || !signature)
		return {error: 'Malformed login.'};

	var err = check_client_data(clientData, 'webauthn.get', expect);
	if (err)
		return {error: err};
	var checked = check_authenticator_data(auth, expect);
	if (checked.error)
		return checked;

	var key = import_key(decode(expect.publicKey) || Buffer.alloc(0),
			expect.alg);
	if (!key)
		return {error: 'Stored passkey is unusable.'};
	var signed = Buffer.concat([auth, sha256(clientData)]);
	var ok;
	try {
		if (key.asymmetricKeyType == 'ed25519')
			ok = crypto.verify(null, signed, key, signature);
		else {
			ok = crypto.createVerify('SHA256').update(signed)
				.verify(key, signature);
		}
	}
	catch (e) {
		ok = false;
	}
	if (!ok)
		return {error: 'Bad passkey signature.'};

	// Counters only ever go up. One going backwards means the credential
	// was cloned. Synced passkeys do not count at all and stay at zero.
	var stored = parseInt(expect.counter, 10) || 0;
	if ((checked.counter || stored) && checked.counter <= stored)
		return {error: 'Passkey counter went backwards.'};
	return {counter: checked.counter};
};
