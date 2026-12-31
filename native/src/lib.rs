//! Exact double midranks for Nautilus RankIC. No float conversion of raw prices.
use ethnum::I256;
use pyo3::prelude::*;
use pyo3::types::{PyFloat, PyList};
use std::cmp::Ordering;

fn compare((a, b): (i128, i128), (c, d): (i128, i128)) -> Ordering {
    match (a.checked_mul(d), c.checked_mul(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => (I256::from(a) * I256::from(d)).cmp(&(I256::from(c) * I256::from(b))),
    }
}

#[pyfunction]
fn ratio_ranks(items: &Bound<'_, PyList>) -> PyResult<Vec<usize>> {
    // A pair of signed 64-bit raw prices has an exact signed 128-bit
    // cross product. Avoid Python big-int shifts on the common path.
    match items.extract::<Vec<(i64, i64)>>() {
        Ok(values) => {
            if values.iter().any(|v| v.1 <= 0) {
                return Err(pyo3::exceptions::PyValueError::new_err(
                    "Expected positive denominator",
                ));
            }
            return Ok(midranks(&values, |(a, b), (c, d)| {
                (i128::from(a) * i128::from(d)).cmp(&(i128::from(c) * i128::from(b)))
            }));
        }
        Err(err) if err.is_instance_of::<pyo3::exceptions::PyOverflowError>(items.py()) => {}
        Err(err) => return Err(err),
    }
    let values = items.extract::<Vec<(i128, i128)>>()?;
    if values.iter().any(|v| v.1 <= 0) {
        return Err(pyo3::exceptions::PyValueError::new_err(
            "Expected positive denominator",
        ));
    }
    Ok(midranks(&values, compare))
}

// Preserve Python comparison semantics for mixed, Decimal, Fraction and
// integer inputs. Only homogeneous builtin floats take this path.
#[pyfunction]
fn float_ranks(items: &Bound<'_, PyList>) -> PyResult<Option<Vec<usize>>> {
    let mut values = Vec::with_capacity(items.len());
    for item in items.iter() {
        if !item.is_exact_instance_of::<PyFloat>() {
            return Ok(None);
        }
        let value = item.extract::<f64>()?;
        if !value.is_finite() {
            return Ok(None);
        }
        values.push(value);
    }
    Ok(Some(midranks(&values, |a, b| {
        a.partial_cmp(&b).expect("finite inputs")
    })))
}

fn midranks<T: Copy>(values: &[T], compare: impl Fn(T, T) -> Ordering) -> Vec<usize> {
    let mut order: Vec<_> = (0..values.len()).collect();
    order.sort_unstable_by(|&i, &j| compare(values[i], values[j]));
    let mut ranks = vec![0; order.len()];
    let mut start = 0;
    while start < order.len() {
        let mut end = start + 1;
        while end < order.len()
            && compare(values[order[start]], values[order[end]]) == Ordering::Equal
        {
            end += 1;
        }
        for &idx in &order[start..end] {
            ranks[idx] = start + end + 1;
        }
        start = end;
    }
    ranks
}

#[pymodule]
fn _alpha_rank(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(float_ranks, m)?)?;
    m.add_function(wrap_pyfunction!(ratio_ranks, m)?)
}
